import type { SpaceContext, SessionProjection, SessionService } from "@polyth/contracts";
import type { CoachStore } from "./index.ts";
import { isCoachTimeZone, localDateAt } from "./home.ts";
import { sendToCoachThread } from "./thread.ts";
import { COACH_PLAN_PROMPT, withCompletion } from "./intake.ts";

interface CoachSessionInput {
  title?: string;
  resume?: boolean;
  /** The day's conversation: one chat per (project, local day). */
  day?: boolean;
  /** The one conversation with the coach (the Coach sheet); sends carry a hidden `<coach-state>`. */
  thread?: boolean;
  text?: string;
  /** Day mode: what the timeline shows for `text` (the hidden message). */
  displayText?: string;
  timeZone?: string;
  /** Day mode: the caller's id for this one message. A repeat of the same id
   *  (a retry, a second tab) is not sent again. */
  clientId?: string;
}

interface CoachSessionResult {
  sessionId: string;
  resumed?: boolean;
  startError?: string;
  /** Set by the day mode: the local day (`YYYY-MM-DD`) the chat belongs to. */
  dayKey?: string;
}

const invalid = (message: string) => Object.assign(new Error(message), { code: "invalid-input" });

export function parseCoachSessionInput(value: Record<string, unknown>): CoachSessionInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid("Expected an object");
  const result: CoachSessionInput = {};
  for (const [key, limit] of [["title", 120], ["text", 4000], ["displayText", 400], ["timeZone", 120], ["clientId", 64]] as const) {
    const raw = value[key];
    if (raw === undefined || raw === null || raw === "") continue;
    if (typeof raw !== "string" || !raw.trim() || raw.trim().length > limit) {
      throw invalid(`${key} must be text between 1 and ${limit} characters`);
    }
    result[key] = raw.trim();
  }
  if (value.resume !== undefined) {
    if (typeof value.resume !== "boolean") throw invalid("resume must be a boolean");
    result.resume = value.resume;
  }
  if (value.day !== undefined) {
    if (typeof value.day !== "boolean") throw invalid("day must be a boolean");
    result.day = value.day;
  }
  if (value.thread !== undefined) {
    if (typeof value.thread !== "boolean") throw invalid("thread must be a boolean");
    result.thread = value.thread;
  }
  if (result.timeZone) {
    try { new Intl.DateTimeFormat("en", { timeZone: result.timeZone }).format(0); }
    catch { throw invalid("timeZone must be a valid IANA time zone"); }
  }
  return result;
}

export const COACH_SESSION_TITLE = "Coach";

/** The title of a day chat: the date in English, e.g. `Saturday, Dec 12`. */
export const dayTitle = (epochMs: number, timeZone: string): string =>
  new Intl.DateTimeFormat("en-US", { timeZone, weekday: "long", month: "short", day: "numeric" }).format(epochMs);

/**
 * Resolve the one session "Ask Coach" resumes.
 *
 * The recorded canonical id wins whenever that session is still live. An
 * install that predates the pointer adopts its most recent Coach session once,
 * so an upgrade does not orphan an ongoing conversation. Scheduled check-ins
 * and reviews create their own sessions and are deliberately NOT adopted —
 * otherwise last night's cron run would silently become "the" Coach chat.
 */
export function resolveCanonicalCoachSession(
  sessions: readonly SessionProjection[],
  input: { projectId: string; spaceId: string; recordedId?: string; adopt: boolean },
): SessionProjection | undefined {
  const owned = sessions.filter((session) => session.projectId === input.projectId
    && session.spaceId === input.spaceId
    && session.status !== "archived");
  const recorded = input.recordedId
    ? owned.find((session) => session.id === input.recordedId)
    : undefined;
  if (recorded || !input.adopt) return recorded;
  return owned
    .filter((session) => session.title === COACH_SESSION_TITLE || session.title.startsWith("Coach · "))
    .filter((session) => !session.title.startsWith("Coach · Daily") && !session.title.startsWith("Coach · Weekly") && !session.title.startsWith("Coach · Evening"))
    .sort((a, b) => (b.lastTurnAt ?? b.createdAt) - (a.lastTurnAt ?? a.createdAt))[0];
}

/** One launch at a time per person in a Space. Canonical sessions remain the durable resume
 * authority; no second session registry, guessed project, or automatic replay. */
export function createCoachSessionFlow(deps: {
  /** Validates that `projectId` is the caller's Coach project (one identical `not-found` otherwise). */
  store(space: SpaceContext, projectId: string): Promise<CoachStore>;
  sessions(space: SpaceContext): Pick<SessionService, "list" | "create" | "send">;
  prepare(space: SpaceContext, projectId: string): void | Promise<void>;
  context(sessionId: string, store: CoachStore): Promise<void>;
  now?(): number;
}) {
  const pending = new Map<string, Promise<CoachSessionResult>>();
  // Last text admitted per person, Space and Coach project. A second tab or a double click repeats the
  // exact same message, and replaying it into a resumed conversation is never
  // what the user meant. Deliberately in-memory: after a restart one duplicate
  // is possible, which is strictly better than a durable replay ledger.
  const lastDelivered = new Map<string, string>();
  // The day's composer is used many times a day, and "ok" twice is two
  // messages: there a repeat is told by the caller's id, never by the text.
  const lastDayMessage = new Map<string, string>();
  const lastThreadMessage = new Map<string, string>();
  const launch = async (space: SpaceContext, projectId: string, raw: Record<string, unknown>): Promise<CoachSessionResult> => {
    // Validate before touching a profile, or spawning.
    const input = parseCoachSessionInput(raw);
    const key = `${space.spaceId}\0${space.userId}\0${projectId}`;
    const previous = pending.get(key);
    const work = (async () => {
      if (previous) await previous.catch(() => undefined);
      const store = await deps.store(space, projectId);
      const sessions = deps.sessions(space);
      const profile = store.profile();
      await deps.prepare(space, projectId);
      const onboarding = profile.onboardingState !== "complete";
      const deliver = async (sessionId: string, text: string, displayText?: string): Promise<CoachSessionResult | undefined> => {
        // Recorded BEFORE the send: an uncertain admission may already have
        // persisted the message, so the retry path must not replay it either.
        lastDelivered.set(key, text);
        try {
          // Canonical admission persists the user message before runtime delivery.
          await sessions.send(sessionId, { text, ...(displayText ? { displayText } : {}) });
          return undefined;
        } catch {
          // Admission can be uncertain. Return the real session for recovery;
          // never create a replacement or replay this text on the next click.
          return {
            sessionId,
            startError: "Coach opened, but the message was not confirmed. Check the conversation before sending it again.",
          };
        }
      };

      if (input.thread) {
        return sendToCoachThread(store, sessions, {
          space,
          projectId,
          ...(input.text ? { text: input.text } : {}),
          ...(input.displayText ? { displayText: input.displayText } : {}),
          ...(input.clientId !== undefined ? { clientId: input.clientId } : {}),
          now: (deps.now ?? Date.now)(),
          seen: lastThreadMessage,
          context: (sessionId) => deps.context(sessionId, store),
        }).then(({ sessionId, startError }) => ({ sessionId, ...(startError ? { startError } : {}) }));
      }
      if (input.day) {
        const timeZone = isCoachTimeZone(profile.timeZone) ? profile.timeZone : "UTC";
        const dayKey = localDateAt((deps.now ?? Date.now)(), timeZone).key;
        const recorded = store.daySessionId(dayKey);
        const live = recorded
          ? (await sessions.list(projectId)).find((session) => session.id === recorded
            && session.projectId === projectId
            && session.spaceId === space.spaceId
            && session.status !== "archived")
          : undefined;
        let sessionId: string;
        if (live) {
          sessionId = live.id;
        } else {
          const created = await sessions.create({ projectId, title: dayTitle((deps.now ?? Date.now)(), timeZone) });
          sessionId = created.id;
          store.setDaySessionId(dayKey, sessionId);
        }
        await deps.context(sessionId, store);
        const repeated = input.clientId !== undefined && lastDayMessage.get(key) === input.clientId;
        if (input.text && !repeated) {
          // Recorded BEFORE the send, like `lastDelivered`: an uncertain
          // admission may already have persisted the message.
          if (input.clientId !== undefined) lastDayMessage.set(key, input.clientId);
          const failed = await deliver(sessionId, input.text, input.displayText);
          if (failed) return { ...failed, ...(live ? { resumed: true } : {}), dayKey };
        }
        return { sessionId, ...(live ? { resumed: true } : {}), dayKey };
      }
      // A reset sets the profile to `new`: old chats must not resurrect setup.
      const existing = input.resume && profile.onboardingState !== "new"
        ? resolveCanonicalCoachSession(await sessions.list(projectId), {
            projectId,
            spaceId: space.spaceId,
            ...(store.canonicalSessionId() ? { recordedId: store.canonicalSessionId()! } : {}),
            adopt: store.canonicalSessionId() === undefined,
          })
        : undefined;
      const interactive = input.resume !== undefined || input.text !== undefined;
      if (existing) {
        // Resuming re-publishes current durable state, so a day-old chat never
        // reasons from a stale snapshot of goals or today.
        store.setCanonicalSessionId(existing.id);
        await deps.context(existing.id, store);
        // A contextual ask ("about this goal") continues the one Coach
        // conversation rather than spawning a competing titled session — unless
        // it is the message that was just admitted, which is a double click.
        if (input.text && lastDelivered.get(key) !== input.text) {
          const failed = await deliver(existing.id, input.text);
          if (failed) return { ...failed, resumed: true };
        }
        return { sessionId: existing.id, resumed: true };
      }

      const session = await sessions.create({
        projectId,
        title: input.title ?? COACH_SESSION_TITLE,
      });
      // Only the generic, resumable conversation becomes the canonical target.
      // An explicitly titled special-purpose session never takes it over.
      if (!input.title) store.setCanonicalSessionId(session.id);
      if (interactive && onboarding) store.updateProfile({
        onboardingState: "started",
        ...(input.timeZone ? { timeZone: input.timeZone } : {}),
      });
      await deps.context(session.id, store);
      if (interactive) {
        const text = input.text ?? (onboarding
          ? "Help me set up Coach. Ask what I would like to make progress on, then help me choose one realistic first step."
          : "Help me choose one useful focus for today. Read my current Coach state before making suggestions.");
        const failed = await deliver(session.id, text);
        if (failed) return failed;
      }
      return { sessionId: session.id };
    })();
    pending.set(key, work);
    try { return await work; }
    finally { if (pending.get(key) === work) pending.delete(key); }
  };

  // The plan request after the intake. It is serialized with `launch` per
  // person and project, and while the previous plan turn of the same chat is
  // still running a repeat returns the same session and sends nothing.
  const planSentAt = new Map<string, { sessionId: string; at: number }>();
  const plan = async (space: SpaceContext, projectId: string, raw: Record<string, unknown>): Promise<{ sessionId: string }> => {
    const input = parseCoachSessionInput({
      ...(raw.timeZone !== undefined ? { timeZone: raw.timeZone } : {}),
      ...(raw.displayText !== undefined ? { text: raw.displayText } : {}),
    });
    const key = `${space.spaceId}\0${space.userId}\0${projectId}`;
    const previous = pending.get(key);
    const work = (async (): Promise<CoachSessionResult> => {
      if (previous) await previous.catch(() => undefined);
      const store = await deps.store(space, projectId);
      const intake = store.getIntake();
      if (!intake?.goal?.trim()) throw Object.assign(new Error("the intake has no goal yet"), { code: "intake-incomplete" });
      const sessions = deps.sessions(space);
      await deps.prepare(space, projectId);
      const clock = (deps.now ?? Date.now)();
      store.setIntake(withCompletion(intake, clock));
      const profile = store.profile();
      store.updateProfile({
        // A person who already finished onboarding keeps that state.
        ...(profile.onboardingState === "complete" ? {} : { onboardingState: "started" as const }),
        ...(input.timeZone && isCoachTimeZone(input.timeZone) ? { timeZone: input.timeZone } : {}),
        ...(intake.style ? { tone: intake.style } : {}),
      });
      const existing = resolveCanonicalCoachSession(await sessions.list(projectId), {
        projectId,
        spaceId: space.spaceId,
        ...(store.canonicalSessionId() ? { recordedId: store.canonicalSessionId()! } : {}),
        adopt: store.canonicalSessionId() === undefined,
      });
      let sessionId: string;
      if (existing) {
        sessionId = existing.id;
        const busy = existing.status === "working" || existing.status === "waiting"
          || existing.status === "reconciling" || existing.status === "epoch-pending";
        const sent = planSentAt.get(key);
        const justSent = sent !== undefined && sent.sessionId === sessionId && clock - sent.at < 5_000;
        store.setCanonicalSessionId(sessionId);
        if (busy || justSent) return { sessionId };
      } else {
        const created = await sessions.create({ projectId, title: COACH_SESSION_TITLE });
        sessionId = created.id;
        store.setCanonicalSessionId(sessionId);
      }
      await deps.context(sessionId, store);
      planSentAt.set(key, { sessionId, at: clock });
      try {
        await sessions.send(sessionId, { text: COACH_PLAN_PROMPT, ...(input.text ? { displayText: input.text } : {}) });
      } catch {
        return {
          sessionId,
          startError: "Coach opened, but the message was not confirmed. Check the conversation before sending it again.",
        };
      }
      return { sessionId };
    })();
    pending.set(key, work);
    try { return await work; }
    finally { if (pending.get(key) === work) pending.delete(key); }
  };
  return Object.assign(launch, { plan });
}
