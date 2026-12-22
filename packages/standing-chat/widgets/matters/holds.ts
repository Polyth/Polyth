// What is leaving the matters of this page. The truth is each chat's own log;
// a press asks the server and reads the log again, so that no place ever says
// more than another. One hook, for the page, the lines, the list and the name.
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import type { JsonObject, PermissionInputDto } from "@polyth/contracts";
import { api } from "@polyth/session/web-api";
import { isLiveStatus } from "../../../../apps/web/src/backgroundSessionFeed.ts";
import { refreshBackgroundSession } from "../../../../apps/web/src/init.ts";
import { getState, reduceSessionModel, useStore } from "../../../../apps/web/src/store.ts";
import { isHeld, leavingOf, type Leaving } from "../../src/leaving.ts";
import { useStanding } from "../context.ts";
import { useVisible } from "../Stream.tsx";
import type { MatterItem } from "./groups.ts";

export type HoldAct = "start" | "stop" | "cancel" | "refuse";
/** What the server answered when it was not what the person asked for. */
export type HoldNote = "released" | "cancelled" | "failed" | "notTaken";

export interface Holds {
  /** What leaves this matter, or left it after it last spoke. */
  of(id: string): Leaving | null;
  /** What has gone, though the matter has newer words of its own. */
  went(id: string): Leaving | null;
  doing(id: string): HoldAct | null;
  note(id: string): HoldNote | null;
  /** Those that leave now or stand halfway. */
  held: readonly MatterItem[];
  /** Their chats are read while this lasts. */
  watched: readonly MatterItem[];
  offline: boolean;
  act(item: MatterItem, what: HoldAct): Promise<boolean>;
}

type Events = ReturnType<typeof getState>["events"][string];
const read = new WeakMap<object, { alive: boolean; leaving: Leaving | null }>();
function readLeaving(sessionId: string, events: Events | undefined, alive: boolean): Leaving | null {
  if (!events) return null;
  const known = read.get(events);
  if (known?.alive === alive) return known.leaving;
  const model = reduceSessionModel(sessionId, events);
  const calls = model.messages.flatMap((message) => (message.kind === "tool" && !message.undone ? [message] : []));
  const leaving = leavingOf(model.permissions.filter((one) => one.sessionId === sessionId), calls, alive);
  read.set(events, { alive, leaving });
  return leaving;
}

const NOTES: Readonly<Record<string, HoldNote>> = { "already-released": "released", "already-cancelled": "cancelled" };

export function useHolds(items: readonly MatterItem[], page: string | null, offline: boolean): Holds {
  // Once something was seen leaving, its chat is read until its end is known.
  const seen = useRef(new Set<string>());
  const near = items.filter(({ matter, move, session }) => move.state === "permission" || !!session?.attention?.permissions || matter.id === page || seen.current.has(matter.id));
  const told = useStore((store) => near.map(({ matter: { sessionId }, session }) => JSON.stringify(readLeaving(sessionId, store.events[sessionId], isLiveStatus(session)))).join("\n"));
  const known = useMemo(() => {
    const all = told.split("\n");
    return new Map(near.map(({ matter }, index) => [matter.id, JSON.parse(all[index] || "null") as Leaving | null]));
    // `near` is told by its ids and by what was read of them.
  }, [told, near.map(({ matter }) => matter.id).join()]);
  for (const [id, leaving] of known) {
    if (leaving && (isHeld(leaving) || leaving.state === "going")) seen.current.add(id);
  }

  const [doing, setDoing] = useState<ReadonlyMap<string, HoldAct>>(new Map());
  const [notes, setNotes] = useState<ReadonlyMap<string, HoldNote & string>>(new Map());
  const latest = useRef(known);
  latest.current = known;
  const running = useRef(new Map<string, Promise<unknown>>());
  const act = useCallback(async ({ matter: { id, sessionId } }: MatterItem, what: HoldAct): Promise<boolean> => {
    // A stop right after the press: that press reaches the server first.
    await running.current.get(id)?.catch(() => undefined);
    const leaving = latest.current.get(id);
    if (!leaving) return false;
    const set = (note: HoldNote | null): void => setNotes((all) => { const next = new Map(all); if (note) next.set(id, note); else next.delete(id); return next; });
    set(null);
    setDoing((all) => new Map(all).set(id, what));
    const { requestId } = leaving;
    const asking: Promise<unknown> = what === "start" ? api.replyPermission(sessionId, requestId, "once")
      : what === "refuse" ? api.replyPermission(sessionId, requestId, "reject") : api.holdPermission(sessionId, requestId, what);
    running.current.set(id, asking);
    try {
      await asking;
      return true;
    } catch (error) {
      set(NOTES[String((error as { code?: unknown } | null)?.code)] ?? (what === "start" || what === "refuse" ? "failed" : "notTaken"));
      return false;
    } finally {
      if (running.current.get(id) === asking) running.current.delete(id);
      // What is shown next is what the log says, not what was hoped.
      await refreshBackgroundSession(sessionId).catch(() => undefined);
      setDoing((all) => { if (all.get(id) !== what) return all; const next = new Map(all); next.delete(id); return next; });
    }
  }, []);

  // A word about a press that is over goes with the state it was about.
  const states = [...known].map(([id, leaving]) => `${id}:${leaving?.requestId}:${leaving?.state}`).join("|");
  const before = useRef(states);
  useEffect(() => {
    if (before.current === states) return;
    const was = new Set(before.current.split("|"));
    before.current = states;
    const changed = states.split("|").filter((one) => !was.has(one)).map((one) => one.split(":")[0]!);
    setNotes((all) => (changed.some((id) => all.get(id) === "notTaken" || all.get(id) === "failed") ? new Map([...all].filter(([id, note]) => !changed.includes(id) || note === "released" || note === "cancelled")) : all));
  }, [states]);

  return useMemo(() => {
    const byId = new Map(items.map((item) => [item.matter.id, item]));
    const of = (id: string): Leaving | null => {
      const leaving = known.get(id) ?? null;
      const item = byId.get(id);
      if (!leaving || !item) return null;
      // What it has said since then is newer than the sending.
      return leaving.told || (leaving.at !== undefined && item.move.state === "question") ? null : leaving;
    };
    const went = (id: string): Leaving | null => { const leaving = known.get(id); return leaving?.told && leaving.state === "gone" ? leaving : null; };
    return {
      of, went, doing: (id: string) => doing.get(id) ?? null, note: (id: string) => notes.get(id) ?? null, offline, act,
      held: items.filter(({ matter }) => isHeld(known.get(matter.id))),
      watched: near.filter(({ matter }) => matter.id !== page),
    };
  }, [items, known, doing, notes, page, offline, act]);
}

/** Milliseconds left by the server's clock, told anew as each second ends and when the page is seen again. */
export function useLeft(until: number | undefined): number | null {
  const { stream } = useStanding();
  const [, tick] = useReducer((count: number) => count + 1, 0);
  const left = until === undefined ? null : Math.max(0, until - stream.now());
  useEffect(() => {
    if (!left) return;
    const timer = setTimeout(tick, (left % 1_000 || 1_000) + 8);
    return () => clearTimeout(timer);
  });
  useEffect(() => {
    if (until === undefined) return;
    document.addEventListener("visibilitychange", tick);
    return () => document.removeEventListener("visibilitychange", tick);
  }, [until]);
  return left;
}

/** Longer than the server itself asks for the names. */
const READ_MS = 8_000;

export interface OutgoingRead {
  requestId: string; tool: string; input: JsonObject | null; about?: PermissionInputDto["about"]; truncated: boolean;
  /** Its content, or what its numbers stand for, could not be read: it cannot be let out from here. */
  failed: boolean;
  /** How often it had changed by then. */
  turn: number;
  /** What was shown before it changed. */
  before?: OutgoingRead;
}
export interface OutgoingShown {
  shown: OutgoingRead | null;
  /** What is shown is not what would go any more: the new one is being read. */
  old: boolean;
  again(): void;
}

/** The whole of what waits to go. It is kept after the press: the page shows what went. */
export function useOutgoing(sessionId: string, leaving: Leaving | null): OutgoingShown {
  const [shown, setShown] = useState<OutgoingRead | null>(null);
  const [asked, ask] = useReducer((count: number) => count + 1, 0);
  const requestId = leaving?.requestId;
  const open = leaving?.state === "open" || isHeld(leaving);
  const changed = leaving?.back === "changed";
  const visible = useVisible();
  // Every time it comes back changed it is read anew, and once more by whoever was away meanwhile.
  const times = useRef({ requestId, changed: false, visible, turn: 0 });
  const was = times.current;
  if (was.requestId !== requestId || was.changed !== changed || was.visible !== visible) {
    const same = was.requestId === requestId;
    times.current = { requestId, changed, visible, turn: !same ? 0 : changed && (!was.changed || (visible && !was.visible)) ? was.turn + 1 : was.turn };
  }
  const { turn } = times.current;
  const own = shown?.requestId === requestId ? shown : null;
  const latest = useRef(own);
  latest.current = own;
  useEffect(() => {
    const has = latest.current;
    if (!requestId || !open || (has?.turn === turn && !has.failed)) return;
    if (has?.turn === turn) setShown(null);
    let gone = false;
    const before = has && !has.failed && has.turn !== turn ? { before: { ...has, before: undefined } as OutgoingRead } : {};
    const set = (read: Omit<OutgoingRead, "requestId" | "turn" | "before">): void => { if (!gone) { gone = true; setShown({ requestId, turn, ...read, ...before }); } };
    const failed = (): void => set({ tool: "", input: null, truncated: false, failed: true });
    const timer = setTimeout(failed, READ_MS);
    api.permissionInput(sessionId, requestId, !!has?.failed).then(({ tool, input, about, truncated }) => set({ tool, input, about, truncated: !!truncated, failed: !input || (!!about && "failed" in about) }), failed);
    return () => { gone = true; clearTimeout(timer); };
  }, [sessionId, requestId, open, turn, asked]);
  return { shown: own, old: !!own && own.turn !== turn, again: ask };
}

/** Only a wait that is felt is shown as one. */
export function useSlow(waiting: boolean): boolean {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!waiting) { setSlow(false); return; }
    const timer = setTimeout(() => setSlow(true), 400);
    return () => clearTimeout(timer);
  }, [waiting]);
  return slow && waiting;
}
