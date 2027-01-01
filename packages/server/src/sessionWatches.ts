import { createHash, randomUUID } from "node:crypto";
import type {
  JsonObject,
  QueueItemDto,
  SessionEvent,
  SessionProjection,
  SessionLiveBackgroundWork,
  SessionService,
  SpaceContext,
} from "@polyth/contracts";
import { liveBackgroundWorkNote, SESSION_PAUSE_ENDED_EVENT, SESSION_START_FAILED_EVENT } from "@polyth/contracts";
import type {
  DurableSessionWatch,
  DurableSessionWatchStop,
  Store,
} from "@polyth/session";
import type {
  ServerSessionWatchCreateInput,
  ServerSessionWatchDelivery,
  ServerSessionWatchDto,
  ServerSessionWatchReason,
  ServerSessionWatchService,
} from "@polyth/plugins";

const REASONS = ["completed", "error", "aborted", "paused"] as const satisfies readonly ServerSessionWatchReason[];
// The default stores what older servers can read: "aborted" already hears
// of pauses (wants).
const DEFAULT_EVENTS = ["completed", "error", "aborted"] as const satisfies readonly ServerSessionWatchReason[];
const DELIVERIES = ["observe", "wake"] as const satisfies readonly ServerSessionWatchDelivery[];
/** `SessionWait.kind` of a wake watch shown on the chat it wakes. */
const SESSION_WATCH_WAIT_KIND = "session";

interface SessionWatchCoordinator extends ServerSessionWatchService {
  withdrawObserved: NonNullable<ServerSessionWatchService["withdrawObserved"]>;
  handled: NonNullable<ServerSessionWatchService["handled"]>;
  /** Event-driven kick from the canonical turnStopped seam. */
  kick(sourceSessionId: string): Promise<void>;
  /** The target's pause ended: deliver the wakes held for it. */
  kickTarget(targetSessionId: string): Promise<void>;
  /** The target works again for another reason: ends held for it join that turn. */
  turnStarted(targetSessionId: string): Promise<void>;
  /** One bounded replay pass after process restart; no polling remains armed. */
  recover(): Promise<void>;
  /** Wait for in-flight deliveries. Persistence is owned by the session Store. */
  close(): Promise<void>;
}

const fail = (code: string, message: string): never => {
  throw Object.assign(new Error(message), { code });
};

const stoppedBy = (value: unknown): { bySessionId?: string } =>
  typeof value === "string" && value ? { bySessionId: value } : {};

const parseStop = ({ type, data }: DurableSessionWatchStop): {
  reason?: ServerSessionWatchReason;
  retrying: boolean;
  /** The agent chat whose session.cancel or interrupting session.send caused
   *  an aborted stop. */
  bySessionId?: string;
  /** That stop was an interrupt: its queued message runs next. */
  interrupted?: boolean;
} => {
  // A pause that ends in Stop finishes the paused work as aborted; one that
  // continued is not a stop.
  if (type === SESSION_PAUSE_ENDED_EVENT) {
    return data.outcome === "stopped"
      ? { reason: "aborted", retrying: false, ...stoppedBy(data.bySessionId) }
      : { retrying: false };
  }
  // A started chat whose runtime could not be created never runs a turn: its
  // watcher hears the failure instead of waiting for a stop that cannot come.
  if (type === SESSION_START_FAILED_EVENT) return { reason: "error", retrying: false };
  const stated = data.reason === "paused"
    ? undefined
    : REASONS.find((reason) => reason === data.reason);
  const reason = stated === "aborted" && data.paused === true ? "paused" : stated;
  return {
    reason,
    retrying: reason === "error" && data.retry !== undefined && data.retry !== null,
    ...(reason === "aborted" ? stoppedBy(data.abortedBySessionId) : {}),
    ...(reason === "aborted" && typeof data.interruptQueueId === "string" && data.interruptQueueId
      ? { interrupted: true }
      : {}),
  };
};

/** A watch for aborts also hears of pauses: one is the other, not yet final. */
const wants = (wanted: ReadonlySet<ServerSessionWatchReason>, reason: ServerSessionWatchReason): boolean =>
  wanted.has(reason) || (reason === "paused" && wanted.has("aborted"));

const canonicalEvents = (events: ServerSessionWatchReason[] | undefined): ServerSessionWatchReason[] => {
  if (events === undefined) return [...DEFAULT_EVENTS];
  if (!Array.isArray(events) || events.length === 0) {
    return fail("invalid-input", "watch events must contain at least one terminal reason");
  }
  const selected = new Set<ServerSessionWatchReason>();
  for (const event of events) {
    if (!REASONS.includes(event)) return fail("invalid-input", `unsupported watch event: ${String(event)}`);
    selected.add(event);
  }
  return REASONS.filter((reason) => selected.has(reason));
};

/** The note was frozen into the terminal event when it was written; read it
 *  back verbatim so a retried delivery replays identical text. */
const storedBackground = (data: JsonObject): SessionLiveBackgroundWork | undefined => {
  const value = data.background as { count?: unknown; names?: unknown } | undefined;
  if (!value || typeof value.count !== "number" || value.count <= 0 || !Array.isArray(value.names)) return undefined;
  return { count: value.count, names: value.names.filter((name): name is string => typeof name === "string") };
};

const dto = (watch: DurableSessionWatch): ServerSessionWatchDto => ({
  id: watch.id,
  sourceSessionId: watch.sourceSessionId,
  targetSessionId: watch.targetSessionId,
  events: canonicalEvents(watch.events as ServerSessionWatchReason[]),
  delivery: watch.delivery,
  once: watch.once,
  ...(watch.each ? { each: true } : {}),
  createdAt: watch.createdAt,
});

// Lines of a wake that `readWake` reads back.
const WAKE_HEADER = "A watched Polyth session has terminated.";
/** The turn ended, the work did not. The watch stays armed for a next turn,
 *  but work that ends without one (or never ends) reports nothing more. */
const WAKE_RUNNING_HEADER = "A watched Polyth session ended its turn, but its background work is still running.";
/** As above, with something it armed (a file, a process, its own subagents)
 *  to continue it. */
const WAKE_WAITING_HEADER = "A watched Polyth session ended its turn, and something it armed will continue it.";
const WAKE_PAUSED_HEADER = "A watched Polyth session was paused by a person.";
const WAKE_ARCHIVED_HEADER = "A watched Polyth session was archived and will not report.";
const WAKE_HEADERS: readonly string[] = [WAKE_HEADER, WAKE_RUNNING_HEADER, WAKE_WAITING_HEADER, WAKE_PAUSED_HEADER, WAKE_ARCHIVED_HEADER];
const WAKE_SESSION = "Session: ";
const WAKE_COMPLETED = "Result: completed successfully";
const WAKE_TURN_ENDED = "Result: the turn ended normally";
const WAKE_BACKGROUND = "Background work: ";
const WAKE_STOP_SEQ = "Terminal event seq: ";
const ISOLATED_NOTE = "If you spawned it with isolation=isolated, its changes reach your checkout only through agent.merge (or agent.discard); agent.list shows what is still unmerged.";

/** A queued wake of this module about `sourceSessionId`: the stop it reports (0
 *  for an archive), and whether the source's own messages show the same. They
 *  do not show a failure, or live background work (also noted under
 *  WAKE_HEADER in the older wording). */
const readWake = (item: QueueItemDto, sourceSessionId: string): { stopSeq: number; shown: boolean } | undefined => {
  const lines = item.text.split("\n");
  if (item.hiddenUserMessage !== true || !WAKE_HEADERS.includes(lines[0]!)
    || lines[1] !== `${WAKE_SESSION}${sourceSessionId}`) return undefined;
  const stopLine = lines.find((line) => line.startsWith(WAKE_STOP_SEQ));
  return {
    stopSeq: stopLine ? Number(stopLine.slice(WAKE_STOP_SEQ.length)) : 0,
    shown: lines.includes(WAKE_COMPLETED) && !lines.some((line) => line.startsWith(WAKE_BACKGROUND)),
  };
};

/** What a wake watch has to tell its target next. */
interface Report {
  watch: DurableSessionWatch;
  source: SessionProjection;
  /** The source's event: its stop, or its archive. */
  seq: number;
  reason: ServerSessionWatchReason | "archived";
  background?: SessionLiveBackgroundWork;
  /** When it happened. */
  at: number;
  /** The same chat failed, was stopped, paused or archived after it: that is
   *  told next, and cannot wait behind a result. */
  urgent?: boolean;
}

/** Something it armed will continue the chat. Nothing continues an archived one. */
const armedToGoOn = (session: SessionProjection): boolean => session.status !== "archived" && !!session.waits?.length;

const staysArmedNote = (sessionId: string): string => `the watch on ${sessionId} stays armed`;

/** A turn that ended with something armed to continue its chat. A wake that
 *  goes again was worded before: what it promised holds. */
const goesOn = ({ reason, background, source, seq, watch }: Report): boolean => {
  if (reason !== "completed" || background) return false;
  return watch.pendingSeq === seq && watch.pendingText
    ? watch.pendingText.includes(staysArmedNote(source.id))
    : armedToGoOn(source);
};

const messageFor = (report: Report): string => {
  const { source, reason, seq: stopSeq, background, watch: { targetSessionId } } = report;
  if (reason === "archived") return archivedMessageFor(source);
  if (goesOn(report)) {
    return [
      WAKE_WAITING_HEADER,
      `${WAKE_SESSION}${source.id}`,
      `Project: ${source.projectId}`,
      WAKE_TURN_ENDED,
      `${WAKE_STOP_SEQ}${stopSeq}`,
      "",
      `Its last message may already hold what you asked for: then go on without waiting. If it does not, end your turn: ${staysArmedNote(source.id)} and wakes you at its next end.`,
    ].join("\n");
  }
  if (reason === "paused") {
    return [
      WAKE_PAUSED_HEADER,
      `${WAKE_SESSION}${source.id}`,
      `Project: ${source.projectId}`,
      "Result: paused",
      `${WAKE_STOP_SEQ}${stopSeq}`,
      "",
      "Its turn was interrupted, but its work is neither finished nor failed: the person will continue it or stop it. Do not replace, restart or message it, and do not treat its partial result as final; agents cannot continue it. This watch stays armed and reports again when it ends. Meanwhile continue whatever does not depend on it.",
    ].join("\n");
  }
  if (reason === "completed" && background) {
    return [
      WAKE_RUNNING_HEADER,
      `${WAKE_SESSION}${source.id}`,
      `Project: ${source.projectId}`,
      WAKE_TURN_ENDED,
      `${WAKE_BACKGROUND}${liveBackgroundWorkNote(background)}`,
      `${WAKE_STOP_SEQ}${stopSeq}`,
      "",
      "Read that session's last message now: if what you asked for is there, continue without waiting. If it is still waiting for that work, it may take another turn when the work ends, and this watch, which stays armed, then reports again. A process left running on purpose (a dev server, a watcher) gives no further report, so do not wait for one.",
    ].join("\n");
  }
  const result = reason === "completed" ? WAKE_COMPLETED : `Result: ${reason === "error" ? "failed" : "was aborted"}`;
  return [
    WAKE_HEADER,
    `${WAKE_SESSION}${source.id}`,
    `Project: ${source.projectId}`,
    result,
    `${WAKE_STOP_SEQ}${stopSeq}`,
    "",
    "Inspect that session with the Polyth session tools if its result matters, then continue your orchestration task.",
    ...(source.parentId === targetSessionId ? [ISOLATED_NOTE] : []),
  ].join("\n");
};

const RESULT: Record<Report["reason"], string> = {
  completed: WAKE_COMPLETED,
  error: "Result: failed",
  aborted: "Result: was aborted",
  paused: "Result: paused by a person, who will continue or stop it; do not replace, restart or message it",
  archived: "Result: archived, it will not report",
};

/** The chats the target still waits for when a wake leaves, by what they do. */
interface StillOut {
  running: string[];
  asking: string[];
}

const stillOutLines = ({ running, asking }: StillOut): string[] => [
  ...(running.length > 0 ? [`Still running, each wakes you when it ends: ${running.join(", ")}`] : []),
  ...(asking.length > 0 ? [`Waiting for a person's answer: ${asking.join(", ")}`] : []),
];

/** One wake for several ends. */
const messageForAll = (reports: readonly Report[]): string => [
  `${reports.length} watched Polyth sessions have ended or stopped. You are woken once for all of them.`,
  ...reports.flatMap((report) => {
    const { source, reason, seq, background } = report;
    const open = goesOn(report) ? "Something it armed will continue it."
      : reason === "completed" && background ? `${WAKE_BACKGROUND}${liveBackgroundWorkNote(background)}` : undefined;
    return [
      "",
      `${WAKE_SESSION}${source.id}`,
      `Project: ${source.projectId}`,
      open ? WAKE_TURN_ENDED : RESULT[reason],
      ...(open ? [`${open} Its last message may already hold what you asked for; ${staysArmedNote(source.id)} for a next turn.`] : []),
      ...(reason === "archived" ? [] : [`${WAKE_STOP_SEQ}${seq}`]),
    ];
  }),
  "",
  "Inspect the sessions whose results matter with the Polyth session tools, all in one step, then continue your orchestration task with all of them in hand.",
  ...(reports.some(({ source, watch }) => source.parentId === watch.targetSessionId) ? [ISOLATED_NOTE] : []),
].join("\n");

/** One wake per end of a session for each chat it wakes: two watches between
 *  the same chats send the same operation, which admission accepts once. */
const wakeOperationId = (targetSessionId: string, reports: readonly Report[]): string => {
  const ends = reports.map(({ source, seq }) => [source.id, seq] as const);
  const [first] = ends;
  return createHash("sha256")
    .update(JSON.stringify(ends.length === 1
      ? ["session-watch-wake", first![0], targetSessionId, first![1]]
      : ["session-watch-wake-together", targetSessionId, ends]))
    .digest("hex")
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, "$1-$2-$3-$4-$5");
};

const archivedMessageFor = (source: SessionProjection): string => [
  WAKE_ARCHIVED_HEADER,
  `${WAKE_SESSION}${source.id}`,
  `Project: ${source.projectId}`,
  "",
  "Continue without waiting for it; inspect its transcript if you need its partial result.",
].join("\n");

/** Whether an archive is news for the chat that watched: not when that chat did
 *  it, when a cleanup did, or when a repeating watch had already heard the end.
 *  An archive from before the log named who did it wakes nobody. */
const archiveIsNews = (data: JsonObject, watch: DurableSessionWatch): boolean => {
  const bySessionId = typeof data.bySessionId === "string" ? data.bySessionId : undefined;
  if (!bySessionId && data.by !== "person") return false;
  return watch.delivery === "wake"
    && bySessionId !== watch.targetSessionId
    && (watch.once || data.unfinished === true);
};

/** How long a one-shot watch holds a completed turn back for the message that
 *  waits behind it. Such a message starts within seconds; one that was taken
 *  back or refused, or whose queue stands still, must not hide the end. */
const NEXT_TURN_WITHIN_MS = 60_000;

/** How long ends wait for the others their idle target still waits for, so
 *  that it is woken once for all, counted from the first of them. Measured over
 *  28 days: 311 of 679 wakes came while another watched chat was still at work,
 *  and each such turn read the whole conversation again. This bound folds most
 *  of them; twice as long would save little more. */
const TOGETHER_WITHIN_MS = 15 * 60_000;

/** A wake that could not be sent is tried again by itself, for about an hour
 *  and ever more rarely: no later event may come to do it, and the chat waits. */
const RETRY_AFTER_MS = 60_000;
const RETRIES = 6;

interface HeldStop {
  seq: number;
  over: boolean;
  timer: NodeJS.Timeout;
}

export function createSessionWatchCoordinator(deps: {
  store: Store;
  sessions(): SessionService;
  broadcast: { event(event: SessionEvent): void };
  now?: () => number;
  /** Tests only: `NEXT_TURN_WITHIN_MS`. */
  nextTurnWithinMs?: number;
  /** Tests only: `TOGETHER_WITHIN_MS`. */
  togetherWithinMs?: number;
  /** Tests only: `RETRY_AFTER_MS`. */
  retryAfterMs?: number;
}): SessionWatchCoordinator {
  const now = deps.now ?? Date.now;
  const togetherWithinMs = deps.togetherWithinMs ?? TOGETHER_WITHIN_MS;
  let closing = false;
  // Everything a chat is woken with goes through one lane, so several ends can
  // share a wake.
  const tails = new Map<string, Promise<unknown>>();
  const holds = new Map<string, HeldStop>();
  /** Idle targets with ends waiting for others: the first of these ends, the
   *  timer of its bound, and when that is up by a clock nobody can set back. */
  const together = new Map<string, { first: string; timer: NodeJS.Timeout; until: number }>();
  /** Targets with a wake that could not be sent. */
  const retries = new Map<string, { timer: NodeJS.Timeout; tries: number }>();

  const open = (): void => {
    if (closing) fail("unavailable", "session watch service is shutting down");
  };

  const sessionSpace = (projection: SessionProjection | undefined): string | undefined =>
    projection?.spaceId ?? (projection ? deps.store.spaceOfSession(projection.id) : undefined);

  const assertSpaceSession = async (
    space: SpaceContext,
    sessionId: string,
    role: "source" | "target",
  ): Promise<SessionProjection> => {
    const projection = await deps.store.projection(sessionId);
    if (!projection || sessionSpace(projection) !== space.spaceId) {
      return fail("not-found", `${role} session is not in the current Space`);
    }
    return projection;
  };

  const appendObservation = async (
    watch: DurableSessionWatch,
    source: SessionProjection,
    reason: ServerSessionWatchReason,
    stopSeq: number,
  ): Promise<void> => {
    if (await deps.store.sessionWatchObservationDelivered(watch.targetSessionId, watch.id, stopSeq)) return;
    const event = await deps.store.append(
      watch.targetSessionId,
      "session/watch-fired",
      {
        watchId: watch.id,
        sourceSessionId: source.id,
        sourceProjectId: source.projectId,
        sourceStopSeq: stopSeq,
        reason,
      } satisfies JsonObject,
      { ignorable: true, producerPlugin: "harness-runtime" },
    );
    deps.broadcast.event(event);
  };

  /** The newest archive after `afterSeq`. A page may be cut by its size, so
   *  only an empty one is the end. */
  const archiveAfter = async (sessionId: string, afterSeq: number): Promise<{ seq: number; time: number; data: JsonObject } | undefined> => {
    let beforeSeq: number | undefined;
    for (;;) {
      const events = await deps.store.events(sessionId, afterSeq, { limit: 500, ...(beforeSeq !== undefined ? { beforeSeq } : {}) });
      const event = events.findLast(({ type }) => type === "session/archived");
      if (event) return { seq: event.seq, time: event.time, data: event.data as JsonObject };
      if (events.length === 0) return undefined;
      beforeSeq = events[0]!.seq;
    }
  };

  // The target's projection lists the wake watches armed on it (`waits`, kind
  // "session"), so the navigator and the chat can show that it waits. One
  // diff against the durable rows covers every way a watch ends — fired once,
  // unwatched, its chat gone — and a watch armed before `waits` existed.
  const targetTails = new Map<string, Promise<void>>();
  const reconcileTargetNow = async (targetSessionId: string): Promise<void> => {
    const sessions = deps.sessions();
    if (!sessions.recordWait) return;
    const target = await deps.store.projection(targetSessionId);
    if (!target) return;
    const shown = new Set((target.waits ?? [])
      .filter((wait) => wait.kind === SESSION_WATCH_WAIT_KIND)
      .map((wait) => wait.id));
    const armed = (await deps.store.sessionWatches({ targetSessionId }))
      .filter((watch) => watch.delivery === "wake");
    for (const watch of armed) {
      if (shown.has(watch.id)) continue;
      const source = await deps.store.projection(watch.sourceSessionId);
      await sessions.recordWait(targetSessionId, {
        op: "armed",
        wait: {
          id: watch.id,
          kind: SESSION_WATCH_WAIT_KIND,
          sourceSessionId: watch.sourceSessionId,
          ...(source?.projectId ? { sourceProjectId: source.projectId } : {}),
          since: watch.createdAt,
        },
      });
    }
    const live = new Set(armed.map((watch) => watch.id));
    for (const id of shown) {
      if (!live.has(id)) await sessions.recordWait(targetSessionId, { op: "ended", id });
    }
  };
  /** Never fails its caller: what a chat shows must not stop a delivery. */
  const reconcileTarget = async (targetSessionId: string): Promise<void> => {
    const previous = targetTails.get(targetSessionId) ?? Promise.resolve();
    const run = previous.then(() => reconcileTargetNow(targetSessionId)).catch((error) => {
      console.warn("[polyth] session watch display update failed", error);
    });
    targetTails.set(targetSessionId, run);
    await run;
    if (targetTails.get(targetSessionId) === run) targetTails.delete(targetSessionId);
  };

  const advance = async (watch: DurableSessionWatch, seq: number): Promise<void> => {
    await deps.store.updateSessionWatch(watch.id, {
      cursorSeq: seq,
      pendingSeq: null,
      pendingOperationId: null,
      pendingText: null,
    });
  };

  const settle = async (watch: DurableSessionWatch, seq: number): Promise<void> => {
    if (watch.once) await deps.store.deleteSessionWatch(watch.id);
    else await advance(watch, seq);
  };

  const endWatch = async (watchId: string, targetSessionId: string): Promise<void> => {
    await deps.store.deleteSessionWatch(watchId);
    await reconcileTarget(targetSessionId);
  };

  /** What follows a completed stop: another turn, which runs or has ended
   *  since, or a message that has yet to start one. A turn that only keeps the
   *  prompt cache warm reports no end of its own. */
  const followedBy = async (
    sourceSessionId: string,
    stop: DurableSessionWatchStop,
    stops: readonly DurableSessionWatchStop[],
    /** Archived in the middle of its work. */
    cutShort: boolean,
  ): Promise<"turn" | "message" | undefined> => {
    if (stops.some((later) => later.seq > stop.seq && parseStop(later).reason)) return "turn";
    // Asked before the log: a message leaves the queue only once it is there.
    const waiting = await deps.store.queueWaiting(sourceSessionId);
    const sent = (await deps.store.eventsOfTypes?.(sourceSessionId, ["user/message"], stop.seq, Number.MAX_SAFE_INTEGER))
      ?.some((event) => (event.data as { keepAlive?: unknown }).keepAlive !== true) ?? false;
    const status = (await deps.store.projection(sourceSessionId))?.status;
    if (sent && (cutShort || status === "working" || status === "waiting")) return "turn";
    return waiting || sent ? "message" : undefined;
  };

  /** Whether the message behind a completed stop still has time to start its
   *  turn. The watch looks again when that time is up. */
  const holdBack = ({ id: watchId, targetSessionId }: DurableSessionWatch, seq: number): boolean => {
    const held = holds.get(watchId);
    if (held?.seq === seq) return !held.over;
    clearTimeout(held?.timer);
    const hold: HeldStop = {
      seq,
      over: false,
      timer: setTimeout(() => {
        hold.over = true;
        void kickTarget(targetSessionId).finally(() => {
          if (holds.get(watchId) === hold) holds.delete(watchId);
        });
      }, deps.nextTurnWithinMs ?? NEXT_TURN_WITHIN_MS),
    };
    hold.timer.unref();
    holds.set(watchId, hold);
    return true;
  };

  /** Works off what the watch has no news in, and returns the next end its
   *  target should hear of. An observing watch notes it at once instead. */
  const nextReport = async (watchId: string): Promise<Report | undefined> => {
    while (!closing) {
      const watch = await deps.store.sessionWatch(watchId);
      if (!watch) return;
      const source = await deps.store.projection(watch.sourceSessionId);
      const target = await deps.store.projection(watch.targetSessionId);
      if (!source || !target) {
        await deps.store.deleteSessionWatch(watch.id);
        if (target) await reconcileTarget(watch.targetSessionId);
        return;
      }
      const sourceSpace = sessionSpace(source);
      const targetSpace = sessionSpace(target);
      if (!sourceSpace || sourceSpace !== watch.spaceId || targetSpace !== watch.spaceId) {
        await deps.store.deleteSessionWatch(watch.id);
        await reconcileTarget(watch.targetSessionId);
        return;
      }

      const archive = source.status === "archived" ? await archiveAfter(source.id, watch.cursorSeq) : undefined;
      if (source.status === "archived" && !archive) {
        await endWatch(watch.id, watch.targetSessionId);
        return;
      }

      const stops = await deps.store.sessionWatchStopsAfter(watch.sourceSessionId, watch.cursorSeq, 128);
      if (stops.length === 0 && !archive) return;
      const putAway = archive && target.status !== "archived" && archiveIsNews(archive.data, watch) ? archive : undefined;

      if (stops.length > 0) {
        const wanted = new Set(canonicalEvents(watch.events as ServerSessionWatchReason[]));
        for (const stop of stops) {
          if (archive && stop.seq >= archive.seq) break;
          const current = await deps.store.sessionWatch(watch.id);
          if (!current) return;
          if (stop.seq <= current.cursorSeq) continue;
          const terminal = parseStop(stop);
          if (terminal.retrying || !terminal.reason || !wants(wanted, terminal.reason)) {
            await advance(current, stop.seq);
            continue;
          }
          const reason = terminal.reason;
          // The watcher stopped this chat itself: waking it to say so starts a
          // turn with no news. Its interrupt is not the end either (the message
          // it sent runs next), so the watch stays armed for that turn's stop;
          // its cancel ends the watch as if it had fired.
          if (reason === "aborted" && current.delivery === "wake" && terminal.bySessionId === current.targetSessionId) {
            if (terminal.interrupted) {
              await advance(current, stop.seq);
              continue;
            }
            await settle(current, stop.seq);
            await reconcileTarget(current.targetSessionId);
            if (current.once) return;
            continue;
          }
          // A wake into a session a person paused would continue it: it waits
          // for the pause to end (kickTarget), in order.
          if (current.delivery === "wake" && target.paused) return;
          // With another turn to come, this one was not the end.
          if (reason === "completed" && current.once) {
            const next = await followedBy(source.id, stop, stops, archive?.data.unfinished === true);
            if (next === "turn") {
              await advance(current, stop.seq);
              continue;
            }
            if (next === "message" && !archive && holdBack(current, stop.seq)) return;
          }
          const background = reason === "completed" ? storedBackground(stop.data) : undefined;
          // It was to go on and was archived instead: that alone is its end.
          if (putAway && (reason === "paused" || (reason === "completed" && (background || source.waits?.length)))) {
            await advance(current, stop.seq);
            continue;
          }
          // A one-shot watch hears of an archive only in place of an end.
          const urgent = (putAway && !current.once) || stops.some((later) => {
            if (later.seq <= stop.seq || (archive && later.seq >= archive.seq)) return false;
            const next = parseStop(later);
            return !next.retrying && !!next.reason && next.reason !== "completed" && wants(wanted, next.reason)
              && next.bySessionId !== current.targetSessionId;
          });
          const report: Report = {
            watch: current, source, seq: stop.seq, reason, at: stop.time ?? now(),
            ...(background ? { background } : {}), ...(urgent ? { urgent } : {}),
          };
          if (current.delivery === "wake") return report;
          await appendObservation(current, source, reason, stop.seq);
          await conclude(report);
          if (current.once && !staysArmed(report)) return;
        }
        const lastStop = stops[stops.length - 1]!;
        const hasMore = stops.length === 128 && !(archive && lastStop.seq >= archive.seq);
        if (hasMore) continue;
      }

      if (!archive) return;
      const current = await deps.store.sessionWatch(watch.id);
      if (!current) return;
      if (putAway) {
        if (target.paused) return;
        return { watch: current, source, seq: putAway.seq, reason: "archived", at: putAway.time };
      }
      await endWatch(current.id, current.targetSessionId);
      return;
    }
  };

  /** Whether a chat is at work, or will be by itself: a message it was sent or
   *  something it armed continues it. One that asks a person is not. */
  const atWork = async (session: SessionProjection): Promise<boolean> =>
    !session.paused && session.status !== "waiting" && session.status !== "archived"
    && (session.status === "working" || session.status === "reconciling" || !!session.waits?.length
      || await deps.store.queueWaiting(session.id));

  /** The chats the target's other wake watches are on. One that ended its turn
   *  with something armed to continue it is among them: it is not done. */
  const stillOut = async (targetSessionId: string, reports: readonly Report[]): Promise<StillOut> => {
    const out: StillOut = { running: [], asking: [] };
    const told = new Map(reports.map((report) => [report.source.id, report]));
    const armed = (await deps.store.sessionWatches({ targetSessionId })).filter((watch) => watch.delivery === "wake");
    for (const sourceSessionId of new Set(armed.map((watch) => watch.sourceSessionId))) {
      const report = told.get(sourceSessionId);
      if (report) {
        if (report.reason === "completed" && armedToGoOn(report.source)) out.running.push(sourceSessionId);
        continue;
      }
      const source = await deps.store.projection(sourceSessionId);
      if (source?.status === "waiting") out.asking.push(sourceSessionId);
      else if (source && await atWork(source)) out.running.push(sourceSessionId);
    }
    return out;
  };

  /** Whether these ends wait for the others. Only results do: a failure, a
   *  stop, a pause or an archive needs the target now and takes the results
   *  along, and so does a watch that asked to be told of each end. The bound
   *  counts from the first of them, whatever the wall clock does meanwhile. */
  const waitsForOthers = (
    targetSessionId: string,
    target: SessionProjection,
    reports: readonly Report[],
    out: StillOut,
  ): boolean => {
    const held = together.get(targetSessionId);
    clearTimeout(held?.timer);
    together.delete(targetSessionId);
    if (target.status === "working" || target.status === "waiting" || target.status === "reconciling") return false;
    if (out.running.length === 0) return false;
    if (reports.some(({ watch, reason, seq, urgent }) => reason !== "completed" || urgent || watch.each || watch.pendingSeq === seq)) return false;
    const earliest = reports.reduce((one, other) => (other.at < one.at ? other : one));
    const first = `${earliest.source.id} ${earliest.seq}`;
    const until = held?.first === first ? held.until : performance.now() + togetherWithinMs;
    const left = Math.min(earliest.at + togetherWithinMs - now(), until - performance.now());
    if (left <= 0) return false;
    const timer = setTimeout(() => void kickTarget(targetSessionId), left);
    timer.unref();
    together.set(targetSessionId, { first, timer, until });
    return true;
  };

  /** Neither a pause nor a turn whose chat goes on without anybody's word,
   *  by its background work or by what it armed, is the end: even a one-shot
   *  watch stays armed for it. */
  const staysArmed = (report: Report): boolean =>
    report.reason === "paused" || report.background !== undefined || goesOn(report);

  const conclude = async (report: Report): Promise<void> => {
    if (report.reason === "archived") await deps.store.deleteSessionWatch(report.watch.id);
    else if (staysArmed(report)) await advance(report.watch, report.seq);
    else await settle(report.watch, report.seq);
  };

  /** Sends what the reports say: one wake for a chat at rest, and one each to a
   *  chat that works, whose running turn takes them at its next step. A wake
   *  whose answer was lost goes again exactly as it was. */
  const deliver = async (
    targetSessionId: string,
    target: SessionProjection,
    reports: readonly Report[],
    out: StillOut,
    failures: Map<string, unknown>,
  ): Promise<void> => {
    const wakes = new Map<string, { text?: string; reports: Report[] }>();
    const add = (operationId: string, report: Report, text?: string): void => {
      const wake = wakes.get(operationId) ?? { reports: [] };
      wake.text ??= text;
      wake.reports.push(report);
      wakes.set(operationId, wake);
    };
    const fresh: Report[] = [];
    for (const report of reports) {
      const { pendingSeq, pendingOperationId, pendingText } = report.watch;
      if (pendingSeq === report.seq && pendingOperationId) add(pendingOperationId, report, pendingText);
      else fresh.push(report);
    }
    const ends = [...new Map(fresh.map((report) => [`${report.source.id} ${report.seq}`, report])).values()];
    const shared = target.status !== "working" && ends.length > 1;
    for (const report of fresh) {
      add(wakeOperationId(targetSessionId, shared ? ends : [report]), report, shared ? messageForAll(ends) : messageFor(report));
    }
    const others = target.status === "working" ? [] : stillOutLines(out);
    for (const [operationId, wake] of wakes) {
      const retried = wake.reports.some(({ watch }) => watch.pendingOperationId === operationId);
      const text = [wake.text ?? messageFor(wake.reports[0]!), ...(retried ? [] : others)].join("\n");
      try {
        for (const { watch, seq } of wake.reports) {
          const updated = await deps.store.updateSessionWatch(watch.id, {
            cursorSeq: watch.cursorSeq,
            pendingSeq: seq,
            pendingOperationId: operationId,
            pendingText: text,
          });
          if (!updated) fail("not-found", "session watch disappeared before delivery");
        }
        await deps.sessions().send(targetSessionId, {
          text,
          delivery: "notice",
          hiddenUserMessage: true,
          clientOperationId: operationId,
        }).catch((error: unknown) => {
          // The id names these ends, not the words: the target has heard of
          // them already, by another watch on the same chat.
          if ((error as { code?: unknown } | undefined)?.code !== "client-operation-conflict") throw error;
        });
        for (const report of wake.reports) await conclude(report);
      } catch (error) {
        for (const { watch } of wake.reports) failures.set(watch.id, error);
      }
    }
    await reconcileTarget(targetSessionId);
  };

  /** Arms the next try of what could not be delivered, or forgets the tries. */
  const retryLater = (targetSessionId: string, failed: boolean): void => {
    const last = retries.get(targetSessionId);
    clearTimeout(last?.timer);
    retries.delete(targetSessionId);
    const tries = (last?.tries ?? 0) + 1;
    if (!failed || closing || tries > RETRIES) return;
    const timer = setTimeout(() => void kickTarget(targetSessionId), (deps.retryAfterMs ?? RETRY_AFTER_MS) * 2 ** (tries - 1));
    timer.unref();
    retries.set(targetSessionId, { timer, tries });
  };

  /** Everything the watches on one chat have to say now. Returns what could
   *  not be delivered, by watch: it stays and is tried again at the next kick,
   *  or by itself. */
  const drainTarget = async (targetSessionId: string): Promise<ReadonlyMap<string, unknown>> => {
    const failures = new Map<string, unknown>();
    while (!closing) {
      const reports: Report[] = [];
      for (const { id } of await deps.store.sessionWatches({ targetSessionId })) {
        if (failures.has(id)) continue;
        try {
          const report = await nextReport(id);
          if (report) reports.push(report);
        } catch (error) {
          failures.set(id, error);
        }
      }
      const target = reports.length > 0 ? await deps.store.projection(targetSessionId) : undefined;
      if (!target) {
        clearTimeout(together.get(targetSessionId)?.timer);
        together.delete(targetSessionId);
        break;
      }
      const out = await stillOut(targetSessionId, reports);
      if (waitsForOthers(targetSessionId, target, reports, out)) break;
      await deliver(targetSessionId, target, reports, out, failures);
    }
    retryLater(targetSessionId, failures.size > 0);
    return failures;
  };

  const drained = async (targetSessionId: string): Promise<ReadonlyMap<string, unknown>> => {
    const previous = tails.get(targetSessionId) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(() => drainTarget(targetSessionId));
    const settled = run.then(() => undefined, () => undefined);
    tails.set(targetSessionId, settled);
    try {
      return await run;
    } finally {
      if (tails.get(targetSessionId) === settled) tails.delete(targetSessionId);
    }
  };

  /** As `drained`, for a caller with nobody to tell: a failure is logged. */
  const kickTarget = async (targetSessionId: string): Promise<void> => {
    if (closing) return;
    try {
      for (const failure of (await drained(targetSessionId)).values()) {
        console.error("[polyth] session watch delivery failed", failure);
      }
    } catch (error) {
      console.error("[polyth] session watch delivery failed", error);
    }
  };

  /** Watches from `cursorSeq` on. createSessionWatch performs the final
   *  duplicate/cycle check and insert in the Store transaction; the immediate
   *  drain closes the race with a stop recorded meanwhile, without polling. */
  const arm = async (
    space: SpaceContext,
    input: Pick<DurableSessionWatch, "sourceSessionId" | "targetSessionId" | "events" | "delivery" | "once" | "each" | "cursorSeq">,
  ): Promise<ServerSessionWatchDto> => {
    const { watch } = await deps.store.createSessionWatch({ ...input, id: randomUUID(), spaceId: space.spaceId, createdAt: now() });
    const failures = await drained(input.targetSessionId);
    if (failures.has(watch.id)) throw failures.get(watch.id);
    await reconcileTarget(input.targetSessionId);
    return dto((await deps.store.sessionWatch(watch.id)) ?? watch);
  };

  /** Takes wakes about the source that wait for the target's turn to end back
   *  out of its queue; one still on its way there is let in first. The row id
   *  is the wake's client operation id, so a retried send of the same stop
   *  replays the withdrawn operation instead of queueing it again. */
  const withdraw = async (
    space: SpaceContext,
    { sourceSessionId, targetSessionId }: { sourceSessionId: string; targetSessionId: string },
    known: (wake: { stopSeq: number; shown: boolean }) => boolean,
  ): Promise<number> => {
    open();
    if (sourceSessionId === targetSessionId) return 0;
    await Promise.all([
      assertSpaceSession(space, sourceSessionId, "source"),
      assertSpaceSession(space, targetSessionId, "target"),
    ]);
    const sessions = deps.sessions();
    if (!sessions.queueList || !sessions.queueRemove) return 0;
    await kickTarget(targetSessionId);
    let withdrawn = 0;
    for (const item of await sessions.queueList(targetSessionId)) {
      const wake = readWake(item, sourceSessionId);
      if (!wake || !known(wake)) continue;
      try {
        await sessions.queueRemove(targetSessionId, item.id);
        withdrawn += 1;
      } catch {
        // Dispatched or removed meanwhile: nothing left to withdraw.
      }
    }
    return withdrawn;
  };

  return {
    async create(space, input: ServerSessionWatchCreateInput) {
      open();
      if (!input || typeof input.sourceSessionId !== "string" || typeof input.targetSessionId !== "string") {
        return fail("invalid-input", "sourceSessionId and targetSessionId are required");
      }
      if (input.sourceSessionId === input.targetSessionId) {
        return fail("invalid-input", "a session cannot watch itself");
      }
      const delivery = input.delivery ?? "wake";
      if (!DELIVERIES.includes(delivery)) return fail("invalid-input", `unsupported watch delivery: ${String(delivery)}`);
      const events = canonicalEvents(input.events);
      const once = input.once !== false;
      if (input.each !== undefined && typeof input.each !== "boolean") return fail("invalid-input", "each must be boolean");
      const [source] = await Promise.all([
        assertSpaceSession(space, input.sourceSessionId, "source"),
        assertSpaceSession(space, input.targetSessionId, "target"),
      ]);
      if (source.status === "archived") {
        return fail("invalid-input", "cannot watch an archived chat; restore it first");
      }

      // Watches never fire retroactively.
      const cursorSeq = await deps.store.latestSeq(input.sourceSessionId);
      return arm(space, {
        sourceSessionId: input.sourceSessionId,
        targetSessionId: input.targetSessionId,
        events,
        delivery,
        once,
        ...(input.each ? { each: true } : {}),
        cursorSeq,
      });
    },

    async list(space, input = {}) {
      open();
      return (await deps.store.sessionWatches({
        spaceId: space.spaceId,
        ...(input.sourceSessionId ? { sourceSessionId: input.sourceSessionId } : {}),
        ...(input.targetSessionId ? { targetSessionId: input.targetSessionId } : {}),
      })).map(dto);
    },

    async remove(space, id, targetSessionId) {
      open();
      if (!id) return false;
      const watch = await deps.store.sessionWatch(id);
      const removed = await deps.store.deleteSessionWatch(id, {
        spaceId: space.spaceId,
        ...(targetSessionId ? { targetSessionId } : {}),
      });
      if (removed && watch) {
        await reconcileTarget(watch.targetSessionId);
        // Ends that waited for this chat have one less to wait for.
        if (together.has(watch.targetSessionId)) await kickTarget(watch.targetSessionId);
      }
      return removed;
    },

    async withdrawObserved(space, { throughSeq, ...pair }) {
      if (!Number.isSafeInteger(throughSeq) || throughSeq <= 0) return 0;
      return withdraw(space, pair, (wake) => wake.shown && wake.stopSeq <= throughSeq);
    },

    async handled(space, { continuedAfter, ...pair }) {
      const withdrawn = await withdraw(space, pair, (wake) => continuedAfter === undefined || wake.stopSeq <= continuedAfter);
      const armed = (await deps.store.sessionWatches(pair)).filter((watch) => watch.delivery === "wake");
      if (continuedAfter === undefined) {
        const ended = armed.filter((watch) => watch.once);
        for (const watch of ended) await endWatch(watch.id, watch.targetSessionId);
        if (together.has(pair.targetSessionId)) await kickTarget(pair.targetSessionId);
        return { withdrawn, watching: ended.length < armed.length };
      }
      if (withdrawn > 0 && armed.length === 0) {
        await arm(space, { ...pair, events: [...DEFAULT_EVENTS], delivery: "wake", once: true, cursorSeq: continuedAfter });
        return { withdrawn, watching: true };
      }
      return { withdrawn, watching: armed.length > 0 };
    },

    async kick(sourceSessionId) {
      if (closing) return;
      const watches = await deps.store.sessionWatches({ sourceSessionId });
      await Promise.all([...new Set(watches.map((watch) => watch.targetSessionId))].map(kickTarget));
    },

    kickTarget,

    async turnStarted(targetSessionId) {
      if (together.has(targetSessionId) || retries.has(targetSessionId)) await kickTarget(targetSessionId);
    },

    async recover() {
      if (closing) return;
      const targets = new Set((await deps.store.sessionWatches()).map((watch) => watch.targetSessionId));
      // Deliberately bounded/sequential at boot: recovery must not stampede
      // runtimes when many durable watches became ready while the server was down.
      for (const targetSessionId of targets) await kickTarget(targetSessionId);
      // Watches armed before chats listed them, or settled while the server
      // was down, are shown (or cleared) once.
      for (const targetSessionId of targets) {
        if (closing) return;
        await reconcileTarget(targetSessionId);
      }
    },

    async close() {
      if (closing) return;
      closing = true;
      for (const { timer } of [...holds.values(), ...together.values(), ...retries.values()]) clearTimeout(timer);
      await Promise.allSettled([...tails.values(), ...targetTails.values()]);
    },
  };
}
