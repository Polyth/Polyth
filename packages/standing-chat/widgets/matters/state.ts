// The matters of one conversation on the page: the stream's records beside
// their chats in the app's store. Nothing is polled; a chat that changes hands
// has the records read again, so what it said about itself comes with it.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { AttachmentRef, SessionProjection } from "@polyth/contracts";
import type { StandingMatterDto } from "@polyth/contracts/standing";
import { api } from "@polyth/session/web-api";
import { refreshBackgroundSession, sendMessage } from "../../../../apps/web/src/init.ts";
import { normalizeQuestions } from "../../../../apps/web/src/questionSerializers.ts";
import { tr } from "../../../../apps/web/src/i18n/index.ts";
import { getState, reduceSessionModel, useStore } from "../../../../apps/web/src/store.ts";
import { isMatterPurpose, MOMENT_MS, turnOf } from "../../src/turn.ts";
import type { MatterNote, StandingStream } from "../stream.ts";
import type { StandingMattersProps } from "../types.ts";
import { wholeAnswer } from "./ask.ts";
import type { MatterItem } from "./groups.ts";
import { useHolds, type Holds } from "./holds.ts";
import type { MatterPlaceOnPage } from "./place.ts";
import type { ResultView } from "./views.tsx";
import { dropTicks } from "./ticks.ts";

export type MatterAct = "accept" | "reopen" | "again" | "goOn";

export interface Matters {
  items: readonly MatterItem[];
  byId: ReadonlyMap<string, MatterItem>;
  /** The one need in colour in the stream: the newest. */
  lead: string | null;
  /** Needs that stand open in the stream. */
  unfolded: ReadonlySet<string>;
  unfold(id: string): void;
  /** Put away on this visit: they may be taken back in place. */
  undoable: ReadonlySet<string>;
  act(item: MatterItem, what: MatterAct): Promise<void>;
  /** No reminders of it, or again; absent where nobody reminds. */
  mute?: ((item: MatterItem, muted: boolean) => Promise<void>) | undefined;
  /** Its page. */
  open(item: MatterItem): void;
  /** The one whose page is open. */
  page: string | null;
  /** Its ordinary chat. */
  chat(item: MatterItem): void;
  /** The person's words go to it whole: as the answer to its open question, else as a message. */
  tell(item: MatterItem, text: string, attachments?: readonly AttachmentRef[]): Promise<void>;
  /** Give the person the field for their own words to it. */
  speak(item: MatterItem): void;
  notes: ReadonlyMap<string, MatterNote>;
  /** What is leaving them, and the way to take it back. */
  holds: Holds;
  views: readonly ResultView[];
  title: string;
  informal: boolean;
  /** The list lies over the stream: its needs are not in view. */
  covered: boolean;
  /** The page stands next to the stream, not over it. */
  beside: boolean;
}

const MattersContext = createContext<Matters | null>(null);
export const MattersProvider = MattersContext.Provider;
export const useMattersOptional = (): Matters | null => useContext(MattersContext);

const NONE: readonly StandingMatterDto[] = [];
const NO_VIEWS: readonly ResultView[] = [];

/** Its open question takes the words; a chat that asks nothing gets them as a message. */
export async function tellMatter({ matter: { sessionId }, move }: MatterItem, text: string, attachments?: readonly AttachmentRef[]): Promise<void> {
  if (move.state === "question" && text.trim()) {
    await refreshBackgroundSession(sessionId).catch(() => undefined);
    const question = reduceSessionModel(sessionId, getState().events[sessionId] ?? []).messages
      .find((message) => message.kind === "question" && message.status === "pending");
    if (question?.kind === "question") {
      await api.answerQuestion(sessionId, question.requestId, wholeAnswer(normalizeQuestions(question.questions), text));
      if (!attachments?.length) return;
    }
  }
  if (!(await sendMessage(text, undefined, undefined, { targetSessionId: sessionId, ...(attachments?.length ? { attachments: [...attachments] } : {}) }))) throw new Error("not sent");
}
/** What a working matter says about itself is read again at most this often. */
const RETELL_MS = 4_000;
const LONGEST_TIMER = 2 ** 31 - 1;
const sameList = <T,>(a: readonly T[], b: readonly T[]): boolean => a.length === b.length && a.every((one, index) => one === b[index]);

function useSessions(ids: readonly string[]): ReadonlyArray<SessionProjection | undefined> {
  const last = useRef<{ all: unknown; ids: readonly string[]; found: ReadonlyArray<SessionProjection | undefined> }>({ all: null, ids: [], found: [] });
  return useStore((store) => {
    if (last.current.all === store.sessions && last.current.ids === ids) return last.current.found;
    const wanted = new Map<string, SessionProjection>();
    const asked = new Set(ids);
    for (const session of store.sessions) if (asked.has(session.id)) wanted.set(session.id, session);
    const next = ids.map((id) => wanted.get(id));
    last.current = { all: store.sessions, ids, found: sameList(next, last.current.found) ? last.current.found : next };
    return last.current.found;
  });
}

/** Null for an owner without matters. */
export function useMatters(stream: StandingStream, records: readonly StandingMatterDto[] | null, own: StandingMattersProps | undefined, offline: boolean, covered: boolean, beside: boolean, place: MatterPlaceOnPage, onSpeak: (item: MatterItem) => void, notes: ReadonlyMap<string, MatterNote>): Matters | null {
  const matters = own && records ? records : NONE;
  const ids = useMemo(() => matters.map(({ sessionId }) => sessionId), [matters]);
  const sessions = useSessions(ids);
  const [clock, tick] = useState(0);
  const items = useMemo<readonly MatterItem[]>(() => {
    const now = stream.now();
    return matters.map((matter, index) => ({ matter, session: sessions[index], move: turnOf(matter, sessions[index], { now, offline }) }));
  }, [stream, matters, sessions, offline, clock]);
  const byId = useMemo(() => new Map(items.map((item) => [item.matter.id, item])), [items]);

  // A day that was waited for comes while the page is open.
  const next = Math.min(...items.flatMap(({ move }) => (move.at && move.state === "planned" ? [move.at + MOMENT_MS] : move.at && move.turn === "theirs" ? [move.at] : [])));
  useEffect(() => {
    if (next === Infinity) return;
    const timer = setTimeout(() => tick((n) => n + 1), Math.min(LONGEST_TIMER, Math.max(0, next - stream.now()) + 500));
    return () => clearTimeout(timer);
  }, [next, stream, clock]);

  const over = items.flatMap(({ matter, move }) => (move.turn === "over" ? [matter.id] : [])).join(" ");
  useEffect(() => { if (over) dropTicks(over.split(" ")); }, [over]);

  // ---- when to read the records again ----
  const reread = useCallback(() => { stream.refresh().catch(() => undefined); }, [stream]);
  const hands = sessions.map((session) => (session ? `${session.id}:${session.status}:${session.lastTurnAt ?? ""}:${session.attention?.questions ?? 0}:${session.attention?.permissions ?? 0}` : "")).join("|");
  const known = useRef({ stream, ids, hands });
  useEffect(() => {
    const was = known.current;
    known.current = { stream, ids, hands };
    // New records come with their own first reading.
    if (was.stream === stream && was.ids === ids && was.hands !== hands) reread();
  }, [stream, ids, hands, reread]);

  const working = items.reduce((sum, { move, session }) => sum + (move.state === "working" ? session?.updatedAt ?? 0 : 0), 0);
  const told = useRef({ working, at: 0 });
  useEffect(() => {
    if (told.current.working === working) return;
    const wait = Math.max(0, told.current.at + RETELL_MS - Date.now());
    const timer = setTimeout(() => {
      told.current = { working, at: Date.now() };
      if (working) reread();
    }, wait);
    return () => clearTimeout(timer);
  }, [working, reread]);

  // Begun by the counterpart in the middle of its turn.
  const strangers = useStore((store) => (own
    ? store.sessions.reduce((all, session) => (isMatterPurpose(session.purpose) && !ids.includes(session.id) ? `${all} ${session.id}` : all), "")
    : ""));
  const met = useRef<Set<string> | null>(null);
  useEffect(() => {
    const now = strangers.split(" ").filter(Boolean);
    const fresh = met.current && now.some((id) => !met.current!.has(id));
    met.current = new Set([...met.current ?? [], ...now]);
    if (fresh) reread();
  }, [strangers, reread]);

  // ---- what stands open in the stream ----
  const lead = useMemo(() => {
    const needs = items.filter(({ move }) => move.turn === "you");
    return needs.length ? needs.reduce((a, b) => (b.matter.spokeAt >= a.matter.spokeAt ? b : a)).matter.id : null;
  }, [items]);
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set());
  const unfold = useCallback((id: string) => setUnfolded((all) => (all.has(id) ? all : new Set([...all, id]))), []);
  // The newest opens by itself, and one that is open stays so.
  if (lead && !unfolded.has(lead)) setUnfolded(new Set([...unfolded, lead]));

  const [undoable, setUndoable] = useState<ReadonlySet<string>>(new Set());
  const act = useCallback(async ({ matter: { id, sessionId } }: MatterItem, what: MatterAct): Promise<void> => {
    if (what === "accept") {
      setUndoable((all) => new Set([...all, id]));
      return stream.closeMatter(id);
    }
    if (what === "reopen") {
      setUndoable((all) => new Set([...all].filter((one) => one !== id)));
      return stream.reopenMatter(id);
    }
    if (what === "goOn") { await api.continuePaused(sessionId, "standing"); return; }
    if (!(await sendMessage(tr("standing.matter.tryAgain"), undefined, undefined, { targetSessionId: sessionId }))) throw new Error("not sent");
  }, [stream]);

  const mute = useMemo(() => stream.muteMatter && (({ matter }: MatterItem, muted: boolean) => stream.muteMatter!(matter.id, muted)), [stream]);
  const openChat = useRef(own?.open);
  openChat.current = own?.open;
  const chat = useCallback(({ matter }: MatterItem) => openChat.current?.(matter.sessionId), []);
  const { page, open: openPage } = place;
  const holds = useHolds(items, page, offline);
  const open = useCallback(({ matter }: MatterItem) => openPage(matter.id), [openPage]);
  const toField = useRef(onSpeak);
  toField.current = onSpeak;
  const speak = useCallback((item: MatterItem) => toField.current(item), []);
  const views = own?.results ?? NO_VIEWS;
  const title = own?.title ?? tr("standing.matters.title");
  const informal = own?.informal ?? false;
  const on = !!own && records !== null;
  return useMemo(
    () => (on ? { items, byId, lead, unfolded, unfold, undoable, act, mute, open, page, chat, tell: tellMatter, speak, notes, holds, views, title, informal, covered, beside } : null),
    [on, items, byId, lead, unfolded, unfold, undoable, act, mute, open, page, chat, speak, notes, holds, views, title, informal, covered, beside],
  );
}
