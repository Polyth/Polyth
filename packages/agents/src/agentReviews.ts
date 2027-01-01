// The weekly review of an agent runs in a chat of its own: one turn on the
// agent's own model, told of its week in figures and words, and answered with
// at most three changes. Nothing changes until the person accepts one. The
// records are one file per agent beside its Space's document. Server-only.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SessionEvent, SessionProjection, SessionService, SessionStatus } from "@polyth/contracts";
import { lastEvents } from "@polyth/standing-chat/server";
import { atomicWriteSync } from "@polyth/plugins/atomic-write";
import type { AgentProposalDto, AgentReviewDto } from "@polyth/session/web-api";
import { AGENT_REVIEW_PURPOSE, AGENTS_PACKAGE_ID } from "./agentSession.ts";
import { localeOf, type AgentMattersDeps } from "./agentMatters.ts";
import { minuteOfDay } from "./agentHeartbeat.ts";
import { budgetExceeded } from "./agentPrompt.ts";
import {
  changedThing, changePatch, parseReview, reviewPrompt, reviewReasons, WEEK_MS, weekOf,
  type AgentChange, type ReviewReason, type ReviewWeek,
} from "./agentReview.ts";
import { agentTimeZone } from "./book.ts";
import { wordsIn } from "./companion.ts";
import type { ScheduleRunRecord, ScheduleTask, ScheduleTaskInput } from "./index.ts";

const DAY_MS = 86_400_000;
/** Reviews begin by day, so what they propose is never told at night. */
const DAY_FROM = 9 * 60;
const DAY_TO = 20 * 60;
/** A review is one answer; one that takes longer is stopped. */
const LONGEST_MS = 30 * 60_000;
/** A chat at rest this long after its question has had its turn. */
const SETTLE_MS = 2 * 60_000;
const AT_REST: ReadonlySet<SessionStatus> = new Set(["idle", "finished", "failed", "archived"]);
const REVIEWS_KEPT = 8;
const PROPOSALS_KEPT = 24;
/** An unanswered proposal is about a week long gone by then. */
const PROPOSAL_MS = 30 * DAY_MS;

interface Review {
  at: number;
  sessionId: string;
  state: "running" | "done" | "failed";
  proposed?: number;
  reasons: ReviewReason[];
  week: ReviewWeek;
}
interface Proposal extends AgentProposalDto { answered?: { at: number; accepted: boolean } }
interface Book {
  /** When the next week is looked at. */
  nextAt?: number;
  /** Newest first. */
  reviews: Review[];
  proposals: Proposal[];
}

export interface AgentReviewsDeps extends Pick<AgentMattersDeps,
  "documentOf" | "task" | "tasks" | "sessionsOf" | "assertMayRun" | "routes" | "onRoute" | "applyPermissions" | "admission" | "log" | "notices" | "now"> {
  /** Its finished runs that started in this time, in any order. */
  runs(task: ScheduleTask, from: number, to: number): readonly ScheduleRunRecord[];
  /** When it wakes, in words. */
  wakes(task: ScheduleTask): string;
  /** Save a change the person accepted, as the agent's settings would. */
  update(id: string, patch: Partial<ScheduleTaskInput>): ScheduleTask;
  abort(sessionId: string): Promise<void>;
  /** Answer a request in the person's absence with "no". */
  decline(sessions: SessionService, sessionId: string, request: { kind: "question" | "permission"; requestId: string }): Promise<void>;
}

const refuse = (code: string, message: string): Error => Object.assign(new Error(message), { code });

/** An agent of the app. A scheduled message is no agent, and one kept in a
 *  repository file is changed there. */
const isReviewed = (task: ScheduleTask): boolean =>
  task.source !== "loop-file" && !task.sessionId && task.target?.mode !== "existing-session";

/** The first look at an agent comes within a week, each at a moment of its own. */
const firstLook = (id: string): number => createHash("sha256").update(id).digest().readUInt32BE(0) % WEEK_MS;

export function createAgentReviews(deps: AgentReviewsDeps) {
  const clock = deps.now ?? Date.now;
  const books = new Map<string, Book>();
  /** Review chats, by chat, with the agent each is about. */
  const chats = new Map<string, string>();
  const starting = new Set<string>();
  let looking = false;

  const fileOf = (task: ScheduleTask): string => join(dirname(deps.documentOf(task)), "reviews", `${encodeURIComponent(task.id)}.json`);
  const bookOf = (task: ScheduleTask): Book => {
    const file = fileOf(task);
    let book = books.get(file);
    if (!book) {
      book = { reviews: [], proposals: [] };
      try {
        const kept = JSON.parse(readFileSync(file, "utf8")) as Partial<Book> | null;
        if (Array.isArray(kept?.reviews) && Array.isArray(kept.proposals)) book = { ...kept, reviews: kept.reviews, proposals: kept.proposals };
      } catch { /* none yet, or damaged: the reviews start anew */ }
      books.set(file, book);
    }
    return book;
  };
  const save = (task: ScheduleTask): void => {
    const book = bookOf(task);
    book.reviews = book.reviews.slice(0, REVIEWS_KEPT);
    book.proposals = book.proposals.slice(0, PROPOSALS_KEPT);
    mkdirSync(dirname(fileOf(task)), { recursive: true });
    atomicWriteSync(fileOf(task), JSON.stringify(book));
  };

  /** It did not come to an answer. Whatever kept it may be over tomorrow; what
   *  is not by then is not tried every day. */
  const failed = (task: ScheduleTask, review: Review): void => {
    const book = bookOf(task);
    review.state = "failed";
    book.nextAt = clock() + (book.reviews.find((one) => one !== review)?.state === "failed" ? WEEK_MS : DAY_MS);
    save(task);
  };

  /** The chat of a review at work. */
  const running = (task: ScheduleTask): string | undefined => bookOf(task).reviews.find(({ state }) => state === "running")?.sessionId;

  const open = (task: ScheduleTask, now: number): Proposal[] =>
    bookOf(task).proposals.filter((one) => !one.answered && now - one.at < PROPOSAL_MS && changePatch(task, one.change));

  const look = (task: ScheduleTask, now: number) => {
    const runs = deps.runs(task, now - 2 * WEEK_MS, now).toSorted((a, b) => a.startedAt - b.startedAt);
    const week = weekOf(runs, now - WEEK_MS, now);
    const before = weekOf(runs, now - 2 * WEEK_MS, now - WEEK_MS);
    const past = bookOf(task).reviews.filter(({ state }) => state === "done");
    return { week, before, runs: runs.filter(({ startedAt, status }) => startedAt >= now - WEEK_MS && status !== "skipped" && status !== "running"), reasons: reviewReasons(week, before, past, now) };
  };

  /** One review now: the week's own, or the person's wish. */
  const start = async (task: ScheduleTask, wake: "schedule" | "manual"): Promise<void> => {
    if (!isReviewed(task)) throw refuse("conflict", "This agent is not reviewed: it is a scheduled message, or kept in a repository file");
    if (starting.has(task.id) || running(task)) throw refuse("conflict", "A review of this agent is under way");
    starting.add(task.id);
    try {
      await deps.assertMayRun(task);
      const now = clock();
      const { week, before, runs, reasons } = look(task, now);
      if (!week.runs) throw refuse("conflict", "This agent did nothing this week, so there is nothing to review");
      const zone = agentTimeZone(task);
      const words = wordsIn(localeOf(task, runs.slice(-20).map(({ headline }) => headline ?? "")));
      const name = task.title?.trim() || "Agent";
      const routes = deps.routes(task);
      const { sessions: creator } = await deps.sessionsOf(task);
      const { id } = await deps.onRoute(task, routes, (execution) => creator.create({
        projectId: task.projectId, title: words("agents.review.chatValue", { name }), purpose: AGENT_REVIEW_PURPOSE,
        origin: { source: AGENTS_PACKAGE_ID, wake, label: name, id: task.id }, ...execution,
      }));
      const review: Review = { at: now, sessionId: id, state: "running", reasons, week };
      const book = bookOf(task);
      chats.set(id, task.id);
      book.reviews.unshift(review);
      book.nextAt = now + WEEK_MS;
      save(task);
      const { sessions, owned } = await deps.sessionsOf(task, id);
      try {
        // It is to read and answer: whatever else it tries has to be asked for.
        await deps.applyPermissions(sessions, id, "ask", owned);
        const text = reviewPrompt(task, {
          week, before, runs, zone, wakes: deps.wakes(task),
          declined: book.proposals.filter(({ answered }) => answered && !answered.accepted).map(({ change }) => change),
          waiting: open(task, now).map(({ change }) => change),
        });
        await deps.onRoute(task, routes, (execution) => sessions.send(id, {
          text, displayText: words("agents.review.askValue", { runs: week.runs, quiet: week.quiet, failed: week.failed }), ...execution,
        }, deps.admission(task)));
      } catch (error) {
        failed(task, review);
        await sessions.archive(id).catch(() => undefined);
        throw error;
      }
    } finally { starting.delete(task.id); }
  };

  /** What the reviewer said since it was last spoken to, and how that turn ended. */
  const lastTurn = async (sessionId: string): Promise<{ words: string; completed: boolean }> => {
    const asked = (events: readonly SessionEvent[]): number => events.findLastIndex(({ type }) => type === "user/message");
    const { events } = await lastEvents(deps.log, sessionId, ["user/message", "assistant/message", "turn/stopped"], (found) => asked(found) >= 0);
    const since = events.slice(asked(events) + 1);
    return {
      words: since.map(({ data }) => (typeof data.text === "string" ? data.text : "")).filter(Boolean).join("\n\n"),
      completed: since.findLast(({ type }) => type === "turn/stopped")?.data.reason === "completed",
    };
  };
  const chatOf = async (task: ScheduleTask, sessionId: string): Promise<SessionProjection | undefined> =>
    (await deps.sessionsOf(task, sessionId)).sessions.snapshot(sessionId).catch(() => undefined);

  /** Whom a notice reaches; null when the agent is to be silent or acts for nobody. */
  const tell = async (task: ScheduleTask, at: number, count: number): Promise<void> => {
    const notices = deps.notices?.();
    if (!notices || task.notify === "off" || !task.ownerUserId || !task.spaceId) return;
    const words = wordsIn(localeOf(task, []));
    await notices.deliver({ userId: task.ownerUserId, spaceId: task.spaceId }, {
      key: `${AGENTS_PACKAGE_ID}:review:${encodeURIComponent(task.id)}:${at}`, projectId: task.projectId,
      title: (task.title?.trim() || "Agent").slice(0, 60), body: words("agents.review.noticeValue", { count }),
      actions: [{ id: "open", title: words("agents.review.look"), mode: "open" }], tap: "open",
    });
  };

  const take = async (task: ScheduleTask, sessionId: string, completed: boolean): Promise<void> => {
    const book = bookOf(task);
    const review = book.reviews.find((one) => one.sessionId === sessionId);
    if (!review) return;
    const words = completed ? (await lastTurn(sessionId)).words.trim() : "";
    // One that never got its question, or was cut, has looked at nothing.
    if (!words) { if (review.state === "running") failed(task, review); return; }
    const declined = new Set(book.proposals.filter(({ answered }) => answered && !answered.accepted).map(({ change }) => JSON.stringify(change)));
    const found = parseReview(words, task, agentTimeZone(task)).filter(({ change }) => !declined.has(JSON.stringify(change)));
    // The person may talk to the reviewer: only an answer with changes in it takes the place of the first.
    const first = review.state !== "done";
    if (!first && !found.length) return;
    review.state = "done";
    review.proposed = found.length;
    // One that was cut and went on by itself counts as if it never failed.
    book.nextAt = Math.max(book.nextAt ?? 0, review.at + WEEK_MS);
    const at = clock();
    const things = new Set(found.map(({ change }) => changedThing(change)));
    book.proposals = [
      ...found.map(({ change, why }): Proposal => ({ id: randomUUID(), at, sessionId, change, why })),
      ...book.proposals.filter((one) => one.answered || (one.sessionId !== sessionId && !things.has(changedThing(one.change)))),
    ];
    save(task);
    if (first && found.length) await tell(task, at, found.length);
  };

  /** A review whose end nobody heard of, after a restart or because it never comes. */
  const catchUp = async (task: ScheduleTask, review: Review, now: number): Promise<void> => {
    if (starting.has(task.id) || now - review.at < SETTLE_MS) return;
    const chat = await chatOf(task, review.sessionId);
    if (!chat || (!chat.resume && AT_REST.has(chat.status))) {
      await take(task, review.sessionId, !!chat && (await lastTurn(review.sessionId)).completed);
      return;
    }
    // A provider's limit may hold it for a day; its time counts from when it goes on.
    const goesOn = chat.resume ? Math.max(now, chat.resume.resumeAt) < review.at + DAY_MS : now - Math.max(review.at, chat.lastTurnAt ?? 0) < LONGEST_MS;
    if (goesOn) return;
    await deps.abort(review.sessionId).catch(() => undefined);
    await take(task, review.sessionId, false);
  };

  /** Begins what is due of one agent; true when a review began. */
  const lookAt = async (task: ScheduleTask): Promise<boolean> => {
    const now = clock();
    const book = bookOf(task);
    const running = book.reviews.find(({ state }) => state === "running");
    if (running) { await catchUp(task, running, now); return false; }
    if (!task.enabled || task.review === "off") return false;
    if (book.nextAt === undefined) { book.nextAt = now + firstLook(task.id); save(task); return false; }
    const minute = minuteOfDay(now, agentTimeZone(task));
    if (book.nextAt > now || minute < DAY_FROM || minute >= DAY_TO) return false;
    const spent = budgetExceeded(task, now);
    // Written down first: a look that fails is not made again each minute.
    book.nextAt = now + (spent ? DAY_MS : WEEK_MS);
    save(task);
    if (spent || !look(task, now).reasons.length) return false;
    await start(task, "schedule");
    return true;
  };

  return {
    start,
    /** The look of the minute: begins what is due, one at a time. */
    async look(): Promise<void> {
      if (looking) return;
      looking = true;
      try {
        for (const task of deps.tasks()) {
          // What is wrong with one agent keeps no other from its review.
          try { if (isReviewed(task) && await lookAt(task)) return; } catch (error) {
            console.error(`[schedule] review of ${task.id} failed`, error);
          }
        }
      } finally { looking = false; }
    },
    isReview: (sessionId: string): boolean => chats.has(sessionId),
    /** What the reviewer asks for while it reviews is refused at once: it is to
     *  read and answer, and nobody sits beside it. Later the person may talk on
     *  there and is asked as in any chat. */
    asks({ sessionId, kind, requestId }: { sessionId: string; kind: "question" | "permission"; requestId?: string }): "done" | false {
      const task = deps.task(chats.get(sessionId) ?? "");
      if (!task || bookOf(task).reviews.find((one) => one.sessionId === sessionId)?.state !== "running") return false;
      if (requestId) {
        void deps.sessionsOf(task, sessionId).then(({ sessions }) => deps.decline(sessions, sessionId, { kind, requestId }))
          .catch((error: unknown) => console.error(`[schedule] a request in the review of ${task.id} could not be answered`, error));
      }
      return "done";
    },
    /** True for the chat of a review: its end is nobody else's news. */
    async turnEnded(sessionId: string, completed: boolean): Promise<boolean> {
      const task = deps.task(chats.get(sessionId) ?? "");
      // Held by a provider's limit it goes on by itself: that is no end.
      if (task && (completed || !(await chatOf(task, sessionId))?.resume)) await take(task, sessionId, completed);
      return chats.has(sessionId);
    },
    /** What the agent's owner is shown of it. */
    shown(task: ScheduleTask): { lastReview?: AgentReviewDto; proposals?: AgentProposalDto[] } {
      if (!isReviewed(task)) return {};
      const [last] = bookOf(task).reviews;
      const proposals = open(task, clock()).map(({ id, at, sessionId, change, why }): AgentProposalDto => ({ id, at, sessionId, change, why }));
      return {
        ...(last ? { lastReview: { at: last.at, sessionId: last.sessionId, state: last.state, ...(last.proposed !== undefined ? { proposed: last.proposed } : {}) } } : {}),
        ...(proposals.length ? { proposals } : {}),
      };
    },
    /** The person's answer; `null` takes a "no" back. */
    answer(task: ScheduleTask, id: string, accepted: boolean | null): void {
      const proposal = bookOf(task).proposals.find((one) => one.id === id);
      if (!proposal) throw refuse("not-found", "This proposal is not there any more");
      if (proposal.answered?.accepted) {
        if (accepted) return;
        throw refuse("conflict", "This change was made; change it back in the agent's settings");
      }
      if (accepted) {
        const patch = changePatch(task, proposal.change);
        if (!patch) throw refuse("conflict", "The agent was changed since this was proposed");
        deps.update(task.id, { ...patch, ...(task.spaceId ? { spaceId: task.spaceId } : {}) });
      }
      if (accepted === null) delete proposal.answered;
      else proposal.answered = { at: clock(), accepted };
      save(task);
    },
    /** A press on a review's notice opens the agent where the changes wait. */
    pressed({ account, notification, actionId }: { account: { userId: string; spaceId: string }; notification: { key: string }; actionId: string }) {
      const task = deps.task(decodeURIComponent(notification.key.split(":")[2] ?? ""));
      if (actionId !== "open" || !task || task.ownerUserId !== account.userId || task.spaceId !== account.spaceId) return { status: "stale" as const };
      return { status: "done" as const, open: { projectId: task.projectId, intent: `plan:${task.id}` } };
    },
    /** To stop it with the agent's account. */
    running,
    /** Known again after a restart. */
    load(): void {
      for (const task of deps.tasks()) for (const { sessionId } of bookOf(task).reviews) chats.set(sessionId, task.id);
    },
    /** The agent is gone: its records go and a review at work is stopped. The
     *  chats stay as its runs' do, and are still known: their end is no news. */
    removed(task: ScheduleTask): void {
      const review = running(task);
      books.delete(fileOf(task));
      rmSync(fileOf(task), { force: true });
      if (review) void deps.abort(review).catch((error: unknown) => console.error(`[schedule] the review of ${task.id} could not be stopped`, error));
    },
  };
}

export type AgentReviews = ReturnType<typeof createAgentReviews>;
export type { AgentChange };
