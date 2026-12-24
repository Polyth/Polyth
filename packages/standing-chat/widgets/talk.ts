// The chat behind the stream while it speaks: its words as they are written,
// whether it works, what it asks and how the turn ended. What was said is the
// page's; the chat's live log is read only from the moment there is something
// to hear, and the page is read again when a turn begins and when it ends.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { delegatedChildRunning } from "@polyth/contracts";
import type { StandingEntryDto } from "@polyth/contracts/standing";
import { api } from "@polyth/session/web-api";
import { useBackgroundSessionFeed } from "../../../apps/web/src/backgroundSessionFeed.ts";
import type { RenderModel } from "../../../apps/web/src/reduce.ts";
import { useSessionModel, useStore } from "../../../apps/web/src/store.ts";
import { liveWords } from "../src/live.ts";
import type { StandingStream } from "./stream.ts";

/** Words are written down four times a second; reading them twice is steady enough. */
const LIVE_READ_MS = 450;

export type StandingQuestion = Extract<RenderModel["messages"][number], { kind: "question" }>;

export interface StandingEnd {
  how: "failed" | "stopped";
  /** Why, in the runtime's own words. */
  reason?: string;
  /** It answers by itself then. */
  resumesAt?: number;
}

/** What the canvas shows of the voice behind the stream. A chat's own is made
 *  by `useStandingTalk`; an owner without one chat tells the same by itself. */
export interface StandingTalk {
  /** The chat it speaks in, for the cards of its requests. */
  sessionId: string | null;
  /** What it says now and the page does not hold yet. */
  live: readonly StandingEntryDto[];
  working: boolean;
  /** What it is doing, when that is known better than "thinking". */
  doing?: string;
  /** Words of an answer come now, for an owner that does not name their entry. */
  writes?: boolean;
  /** The entry being written. */
  writing: string | null;
  since: number | null;
  /** The last turn brought no whole answer. */
  ended: StandingEnd | null;
  /** Requests that wait for the person, for the host's own cards. */
  permissions: readonly string[];
  questions: readonly StandingQuestion[];
  /** Forms for a key that are open: the vault's own, for the host to mount. */
  secrets: readonly string[];
  /** Have the live log at hand: words are about to go out. */
  warm(): void;
  stop(): Promise<void>;
}

const NOTHING: readonly StandingEntryDto[] = [];

export function useStandingTalk(stream: StandingStream, sessionId: string | null | undefined): StandingTalk {
  const id = sessionId ?? null;
  const { entries, today } = useSyncExternalStore(stream.subscribe, stream.getState);
  const page = entries.get(today) ?? NOTHING;
  const session = useStore((state) => (id ? state.sessions.find((candidate) => candidate.id === id) : undefined));
  const working = !!session && delegatedChildRunning(session.status);
  const [warmed, setWarmed] = useState<string | null>(null);
  // Once heard, a chat is followed until the page is left: its last words stay
  // on screen until the page brings them.
  const heard = useRef<string | null>(null);
  if (id && (working || session?.status === "failed" || warmed === id)) heard.current = id;
  const followed = id !== null && heard.current === id ? id : null;
  useBackgroundSessionFeed(followed, session, undefined, LIVE_READ_MS);
  const model = useSessionModel(followed);

  const turn = `${id}:${working}:${session?.lastTurnAt ?? ""}`;
  const read = useRef(turn);
  useEffect(() => {
    if (read.current === turn) return;
    read.current = turn;
    void stream.refresh().catch(() => undefined);
  }, [stream, turn]);

  // `version` moves with every event; the model itself is updated in place.
  const live = useMemo(() => (followed ? liveWords(model.messages, followed, page) : NOTHING), [model.messages, model.version, followed, page]);
  const last = live.at(-1);
  const written = model.messages.findLast((message) => message.kind === "assistant");
  const { turn: state, startFailure } = model;
  // What either of them has said since: the talk went on after that end.
  const spokeAfter = page.findLast((entry) => entry.kind === "them" || entry.kind === "you")?.at ?? 0;

  let ended: StandingEnd | null = null;
  if (!working && startFailure) ended = { how: "failed", reason: startFailure.message };
  else if (!working && state && (state.stoppedAt ?? 0) >= spokeAfter) {
    if (state.status === "aborted") ended = { how: "stopped" };
    if (state.status === "failed") {
      ended = {
        how: "failed", ...(state.error ? { reason: state.error } : {}),
        ...(state.limit?.resumeAt ? { resumesAt: state.limit.resumeAt } : {}),
      };
    }
  }

  const warm = useCallback(() => setWarmed(id), [id]);
  const stop = useCallback(async () => { if (id) await api.abort(id, "standing"); }, [id]);
  return {
    sessionId: id,
    live,
    working,
    writing: working && last && written?.kind === "assistant" && !written.finalized && last.id.endsWith(`:${written.id}`) ? last.id : null,
    since: working ? state?.startedAt ?? null : null,
    ended,
    permissions: model.permissions.filter((request) => request.status === "pending").map((request) => request.requestId),
    questions: model.messages.filter((message): message is StandingQuestion => message.kind === "question" && message.status === "pending"),
    secrets: model.secrets.filter(({ status }) => status === "pending").map(({ requestId }) => requestId),
    warm,
    stop,
  };
}
