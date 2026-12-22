import type { AttachmentRef, SessionProjection, SessionService, SpaceContext } from "@polyth/contracts";
import { noLoad } from "./holds.ts";
import { buildCoachHome } from "./home.ts";
import type { CoachStore } from "./index.ts";
import { resultItem, resultMeasure } from "./results.ts";
import { isAboutGuardTopic } from "./about.ts";
import { leaveOpenLine } from "./lines.ts";

/** Title of the one conversation with the coach (a Polyth chat, in the Coach project). */
export const COACH_THREAD_TITLE = "Coach";
export const COACH_STATE_MAX_CHARS = 2000;
export const THREAD_KEY_PREFIX = "thread:";

export const threadKey = (userId: string): string => `${THREAD_KEY_PREFIX}${userId}`;

const clip = (value: string | undefined, max: number): string | undefined => {
  if (!value) return undefined;
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
};

const SAID_MS = 24 * 3_600_000;
const SAID_MAX = 6;

/** What was said without the model, by either side: it could not have heard it. Newest last. */
function saidInSetWords(store: CoachStore, nowMs: number): Array<{ by: "coach" | "person"; text: string; about?: string }> {
  return store.listLinesBetween(nowMs - SAID_MS, nowMs + 60_000).slice(-SAID_MAX).map((line) => ({
    by: line.side === "you" ? "person" as const : "coach" as const,
    text: clip(line.text, 160)!,
    ...(typeof line.data.about === "string" ? { about: clip(line.data.about, 60)! } : {}),
  }));
}

/**
 * The fresh compact state that rides on every thread message as hidden text:
 * the day, the ring, the goal and its measure, the last moments and answers.
 * Never longer than `COACH_STATE_MAX_CHARS`; whole facts are dropped, never cut.
 */
export function buildCoachStateBlock(store: CoachStore, nowMs: number): string {
  const home = buildCoachHome(store, { now: nowMs });
  const goal = store.listGoals("active").find((item) => item.priority === 3) ?? store.listGoals("active")[0];
  const results = store.listPracticeResults({ limit: 3 }).map((result) => {
    const measure = resultMeasure(store, result);
    return {
      date: result.date,
      title: clip(resultItem(store, result.kind, result.itemId)?.title, 60),
      outcome: result.outcome,
      ...(result.feel !== undefined ? { feel: result.feel } : {}),
      ...(measure ? { measure: { label: measure.label, unit: measure.unit, value: measure.value } } : {}),
    };
  });
  const outreach = store.listOutreach({ sinceMs: nowMs - 7 * 24 * 3_600_000, limit: 3 }).map((row) => ({
    kind: row.kind,
    at: row.sentAt ?? row.dueAt,
    ...(row.action ? { answer: row.action } : {}),
  }));
  const limits = store.listAbout()
    .filter((fact) => (fact.state === "now" || fact.state === "asked") && isAboutGuardTopic(fact.topic))
    .slice(0, 6)
    .map((fact) => clip(fact.avoid ? `${fact.text}; ${fact.avoid}` : fact.text, 110)!);
  const said = saidInSetWords(store, nowMs);
  // Named before anything else, and never dropped.
  const stop = noLoad(home.held);
  const full = {
    day: home.date,
    ring: home.today.count,
    goal: goal ? { title: clip(goal.title, 120), ...(goal.measure ? { measure: goal.measure } : {}) } : undefined,
    results,
    outreach,
    ...(said.length ? { said } : {}),
    // Health limits never leave: results, outreach and the set words are dropped first.
    limits,
  };
  const attempts: Array<Record<string, unknown>> = [
    full,
    { ...full, results: results.slice(0, 1), outreach: outreach.slice(0, 1) },
    { day: full.day, ring: full.ring, goal: goal ? { title: clip(goal.title, 120) } : undefined, ...(said.length ? { said } : {}), limits },
    { day: full.day, ring: full.ring, goal: goal ? { title: clip(goal.title, 120) } : undefined, limits },
    { day: full.day, ring: full.ring, limits },
  ];
  const wrap = (body: Record<string, unknown>) =>
    `<coach-state as-of="${new Date(nowMs).toISOString()}">${JSON.stringify({ ...stop, ...body })}</coach-state>`;
  for (const body of attempts) {
    const block = wrap(body);
    if (block.length <= COACH_STATE_MAX_CHARS) return block;
  }
  return wrap({ day: full.day, limits });
}

export interface CoachThreadSendInput {
  text: string;
  clientId?: string;
}

export interface CoachThreadResult {
  sessionId: string;
  startError?: string;
}

type ThreadSessions = Pick<SessionService, "list" | "create" | "send">;

/** The recorded thread session while it still exists and is not archived. */
export async function liveThreadSession(
  store: CoachStore,
  sessions: Pick<SessionService, "list">,
  space: SpaceContext,
  projectId: string,
): Promise<SessionProjection | undefined> {
  const recorded = store.kvGet(threadKey(space.userId));
  if (!recorded) return undefined;
  return (await sessions.list(projectId)).find((session) => session.id === recorded
    && session.projectId === projectId
    && session.spaceId === space.spaceId
    && session.status !== "archived");
}

const defaultSeen = new Map<string, string>();

/**
 * Send one message into the person's single coach thread, creating the session
 * when there is none (or the recorded one was deleted or archived: the old one
 * stays as history). The caller passes a store already validated for the
 * person's own Coach project. Used by the session route and, later, by the
 * weekly-summary `discuss` route.
 */
export async function sendToCoachThread(
  store: CoachStore,
  sessions: ThreadSessions,
  input: {
    space: SpaceContext;
    projectId: string;
    text?: string;
    /** What the timeline shows for `text`; `text` itself when absent, nothing at all when it is empty. */
    displayText?: string;
    clientId?: string;
    /** From the caller; `sessions.send` checks each one against the project. */
    attachments?: AttachmentRef[];
    now?: number;
    /** Per-flow clientId memory; a repeat of the same id is not sent again. */
    seen?: Map<string, string>;
    context?(sessionId: string): Promise<void>;
  },
): Promise<CoachThreadResult & { created: boolean }> {
  const now = input.now ?? Date.now();
  const live = await liveThreadSession(store, sessions, input.space, input.projectId);
  let sessionId = live?.id;
  let created = false;
  if (!sessionId) {
    sessionId = (await sessions.create({ projectId: input.projectId, title: COACH_THREAD_TITLE })).id;
    store.kvSet(threadKey(input.space.userId), sessionId);
    created = true;
  }
  if (created) await input.context?.(sessionId);
  const text = input.text?.trim();
  if (!text && !input.attachments?.length) return { sessionId, created };
  const lastClientId = input.seen ?? defaultSeen;
  const key = `${input.space.spaceId}\0${input.space.userId}\0${input.projectId}`;
  if (input.clientId !== undefined && lastClientId.get(key) === input.clientId) return { sessionId, created };
  // Recorded BEFORE the send: an uncertain admission may already hold the message.
  if (input.clientId !== undefined) lastClientId.set(key, input.clientId);
  // The person's next message answers an open question even when they did not tap an answer.
  const openAsk = store.openAsk();
  if (openAsk) store.closeAsk(openAsk.id, "passed");
  leaveOpenLine(store, now);
  try {
    await sessions.send(sessionId, {
      text: `${buildCoachStateBlock(store, now)}\n\n${text ?? ""}`.trimEnd(),
      displayText: input.displayText === undefined ? text ?? "" : input.displayText.trim(),
      ...(input.attachments?.length ? { attachments: input.attachments } : {}),
      ...(input.clientId !== undefined ? { clientOperationId: input.clientId } : {}),
    });
  } catch {
    return {
      sessionId,
      created,
      startError: "Coach opened, but the message was not confirmed. Check the conversation before sending it again.",
    };
  }
  return { sessionId, created };
}
