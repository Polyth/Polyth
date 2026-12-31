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
  createdAt: watch.createdAt,
});

// Lines of a wake that `readWake` reads back.
const WAKE_HEADER = "A watched Polyth session has terminated.";
/** The turn ended, the work did not. The watch stays armed for a next turn,
 *  but work that ends without one (or never ends) reports nothing more. */
const WAKE_RUNNING_HEADER = "A watched Polyth session ended its turn, but its background work is still running.";
const WAKE_PAUSED_HEADER = "A watched Polyth session was paused by a person.";
const WAKE_ARCHIVED_HEADER = "A watched Polyth session was archived and will not report.";
const WAKE_HEADERS: readonly string[] = [WAKE_HEADER, WAKE_RUNNING_HEADER, WAKE_PAUSED_HEADER, WAKE_ARCHIVED_HEADER];
const WAKE_SESSION = "Session: ";
const WAKE_COMPLETED = "Result: completed successfully";
const WAKE_BACKGROUND = "Background work: ";
const WAKE_STOP_SEQ = "Terminal event seq: ";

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

// The text is a pure function of immutable facts (ids, stop, parentage): a
// retried wake reuses its client operation id and must replay the same text.
const messageFor = (
  source: SessionProjection,
  reason: ServerSessionWatchReason,
  stopSeq: number,
  targetSessionId: string,
  background?: SessionLiveBackgroundWork,
): string => {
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
      "Result: the turn ended normally",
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
    ...(source.parentId === targetSessionId
      ? ["If you spawned it with isolation=isolated, its changes reach your checkout only through agent.merge (or agent.discard); agent.list shows what is still unmerged."]
      : []),
  ].join("\n");
};

/** One wake per end of a session for each chat it wakes: two watches between
 *  the same chats send the same operation, which admission accepts once. */
const wakeOperationId = (watch: DurableSessionWatch, seq: number): string =>
  createHash("sha256")
    .update(JSON.stringify(["session-watch-wake", watch.sourceSessionId, watch.targetSessionId, seq]))
    .digest("hex")
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, "$1-$2-$3-$4-$5");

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
}): SessionWatchCoordinator {
  const now = deps.now ?? Date.now;
  let closing = false;
  const tails = new Map<string, Promise<void>>();
  const holds = new Map<string, HeldStop>();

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

  /** `text` reports the source's event `seq`. A target that is working gets it
   *  in its running turn. */
  const wake = async (watch: DurableSessionWatch, seq: number, text: string): Promise<void> => {
    let operationId = watch.pendingSeq === seq ? watch.pendingOperationId : undefined;
    if (!operationId) {
      operationId = wakeOperationId(watch, seq);
      const updated = await deps.store.updateSessionWatch(watch.id, {
        cursorSeq: watch.cursorSeq,
        pendingSeq: seq,
        pendingOperationId: operationId,
      });
      if (!updated) return fail("not-found", "session watch disappeared before delivery");
    }
    await deps.sessions().send(watch.targetSessionId, {
      text,
      delivery: "notice",
      hiddenUserMessage: true,
      clientOperationId: operationId,
    });
  };

  /** The newest archive after `afterSeq`. A page may be cut by its size, so
   *  only an empty one is the end. */
  const archiveAfter = async (sessionId: string, afterSeq: number): Promise<{ seq: number; data: JsonObject } | undefined> => {
    let beforeSeq: number | undefined;
    for (;;) {
      const events = await deps.store.events(sessionId, afterSeq, { limit: 500, ...(beforeSeq !== undefined ? { beforeSeq } : {}) });
      const event = events.findLast(({ type }) => type === "session/archived");
      if (event) return { seq: event.seq, data: event.data as JsonObject };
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

  const settle = async (watch: DurableSessionWatch, seq: number): Promise<void> => {
    if (watch.once) {
      await deps.store.deleteSessionWatch(watch.id);
      await reconcileTarget(watch.targetSessionId);
      return;
    }
    await deps.store.updateSessionWatch(watch.id, {
      cursorSeq: seq,
      pendingSeq: null,
      pendingOperationId: null,
    });
  };

  const advance = async (watch: DurableSessionWatch, seq: number): Promise<void> => {
    await deps.store.updateSessionWatch(watch.id, {
      cursorSeq: seq,
      pendingSeq: null,
      pendingOperationId: null,
    });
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
  ): Promise<"turn" | "message" | undefined> => {
    if (stops.some((later) => later.seq > stop.seq && parseStop(later).reason)) return "turn";
    // Asked before the log: a message leaves the queue only once it is there.
    const waiting = await deps.store.queueWaiting(sourceSessionId);
    const sent = (await deps.store.eventsOfTypes?.(sourceSessionId, ["user/message"], stop.seq, Number.MAX_SAFE_INTEGER))
      ?.some((event) => (event.data as { keepAlive?: unknown }).keepAlive !== true) ?? false;
    const status = (await deps.store.projection(sourceSessionId))?.status;
    if (sent && (status === "working" || status === "waiting")) return "turn";
    return waiting || sent ? "message" : undefined;
  };

  /** Whether the message behind a completed stop still has time to start its
   *  turn. The watch looks again when that time is up. */
  const holdBack = (watchId: string, seq: number): boolean => {
    const held = holds.get(watchId);
    if (held?.seq === seq) return !held.over;
    clearTimeout(held?.timer);
    const hold: HeldStop = {
      seq,
      over: false,
      timer: setTimeout(() => {
        hold.over = true;
        void serialized(watchId)
          .catch((error) => console.error("[polyth] held session watch delivery failed", error))
          .finally(() => {
            if (holds.get(watchId) === hold) holds.delete(watchId);
          });
      }, deps.nextTurnWithinMs ?? NEXT_TURN_WITHIN_MS),
    };
    hold.timer.unref();
    holds.set(watchId, hold);
    return true;
  };

  const drainWatch = async (watchId: string): Promise<void> => {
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
            if (current.once) return;
            continue;
          }
          // A wake into a session a person paused would continue it: it waits
          // for the pause to end (kickTarget), in order.
          if (current.delivery === "wake" && target.paused) return;
          // With another turn to come, this one was not the end.
          if (reason === "completed" && current.once) {
            const next = await followedBy(source.id, stop, stops);
            if (next === "turn") {
              await advance(current, stop.seq);
              continue;
            }
            if (next === "message" && !archive && holdBack(current.id, stop.seq)) return;
          }
          const background = reason === "completed" ? storedBackground(stop.data) : undefined;
          if (current.delivery === "observe") {
            await appendObservation(current, source, reason, stop.seq);
          } else {
            await wake(current, stop.seq, messageFor(source, reason, stop.seq, current.targetSessionId, background));
          }
          // Neither a pause nor a turn that left background work running is
          // the end: even a one-shot watch stays armed for it.
          if (reason === "paused" || background) {
            await advance(current, stop.seq);
            continue;
          }
          await settle(current, stop.seq);
          if (current.once) return;
        }
        const lastStop = stops[stops.length - 1]!;
        const hasMore = stops.length === 128 && !(archive && lastStop.seq >= archive.seq);
        if (hasMore) continue;
      }

      if (!archive) return;
      const current = await deps.store.sessionWatch(watch.id);
      if (!current) return;
      if (target.status !== "archived" && archiveIsNews(archive.data, current)) {
        if (target.paused) return;
        await wake(current, archive.seq, archivedMessageFor(source));
      }
      await endWatch(current.id, current.targetSessionId);
      return;
    }
  };

  const serialized = async (watchId: string): Promise<void> => {
    const previous = tails.get(watchId) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(() => drainWatch(watchId));
    const settled = run.then(() => undefined, () => undefined);
    tails.set(watchId, settled);
    try {
      await run;
    } finally {
      if (tails.get(watchId) === settled) tails.delete(watchId);
    }
  };

  /** Watches from `cursorSeq` on. createSessionWatch performs the final
   *  duplicate/cycle check and insert in the Store transaction; the immediate
   *  drain closes the race with a stop recorded meanwhile, without polling. */
  const arm = async (
    space: SpaceContext,
    input: Pick<DurableSessionWatch, "sourceSessionId" | "targetSessionId" | "events" | "delivery" | "once" | "cursorSeq">,
  ): Promise<ServerSessionWatchDto> => {
    const { watch } = await deps.store.createSessionWatch({ ...input, id: randomUUID(), spaceId: space.spaceId, createdAt: now() });
    await serialized(watch.id);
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
    const watches = await deps.store.sessionWatches({ sourceSessionId, targetSessionId });
    await Promise.allSettled(watches.map((watch) => serialized(watch.id)));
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
      if (removed && watch) await reconcileTarget(watch.targetSessionId);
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
      const ids = await deps.store.sessionWatchIdsForSource(sourceSessionId);
      const results = await Promise.allSettled(ids.map((id) => serialized(id)));
      for (const result of results) {
        if (result.status === "rejected") {
          console.error("[polyth] session watch delivery failed", result.reason);
        }
      }
    },

    async kickTarget(targetSessionId) {
      if (closing) return;
      const watches = await deps.store.sessionWatches({ targetSessionId });
      const results = await Promise.allSettled(watches.map((watch) => serialized(watch.id)));
      for (const result of results) {
        if (result.status === "rejected") {
          console.error("[polyth] held session watch delivery failed", result.reason);
        }
      }
    },

    async recover() {
      if (closing) return;
      const watches = await deps.store.sessionWatches();
      // Deliberately bounded/sequential at boot: recovery must not stampede
      // runtimes when many durable watches became ready while the server was down.
      for (const watch of watches) {
        try {
          await serialized(watch.id);
        } catch (error) {
          console.error("[polyth] session watch recovery failed", error);
        }
      }
      // Watches armed before chats listed them, or settled while the server
      // was down, are shown (or cleared) once.
      for (const targetSessionId of new Set(watches.map((watch) => watch.targetSessionId))) {
        if (closing) return;
        await reconcileTarget(targetSessionId);
      }
    },

    async close() {
      if (closing) return;
      closing = true;
      for (const { timer } of holds.values()) clearTimeout(timer);
      await Promise.allSettled([...tails.values(), ...targetTails.values()]);
    },
  };
}
