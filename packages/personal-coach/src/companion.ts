/**
 * The Coach day for a surface outside this package (the watch), and the way to
 * talk back. Every method acts for the caller's `SpaceContext` in their own
 * Coach project, runs the code the pages run, and keeps nothing between calls.
 */
import type { Project, SessionService, SpaceContext } from "@polyth/contracts";
import { serverServiceKey } from "@polyth/plugins";
import { buildCoachHome, isCoachTimeZone, localDateAt, localInstant } from "./home.ts";
import type { CoachStep, CoachStore } from "./index.ts";
import { accountOf } from "./outreachActions.ts";
import { outreachCards, pressOutreachCard } from "./outreachRoutes.ts";
import { coachProjectNotFound, type PersonalCoachService } from "./service.ts";
import type { CoachLaunch } from "./sessionRoute.ts";
import type { ReminderNotices } from "./taskReminders.ts";
import { liveThreadSession } from "./thread.ts";

export interface CoachTodayItem {
  kind: "task" | "practice"; id: string; title: string;
  /** Short plain detail: the goal it serves, else its first set ("3 x 12"), max 80 chars. */
  detail?: string;
  /** How long it is meant to take. */
  minutes?: number;
  /** Moment it is planned for (ms), when it has a time today. */
  at?: number;
  done: boolean;
  /** On hold (health limit or pause): shown, not offered. */
  held?: true;
}

export interface CoachCard { id: string; title: string; body: string; at: number; actions: Array<{ id: string; title: string }>; /** What was answered, once answered. */ answered?: string }

export interface CoachGlance {
  projectId: string; name: string;
  /** The live thread chat, when there is one. */
  sessionId?: string;
  /** Local date key of the day shown. */
  date: string;
  ring: { done: number; total: number };
  /** Open first (by time), then done; max 20. */
  today: CoachTodayItem[];
  overdue: number;
  /** Today's outreach cards, newest first, max 6 (same source as the Today page: `outreachCards`). */
  cards: CoachCard[];
}

export interface CoachCompanion {
  /** undefined when the person has no Coach project in this Space or its setup is not complete enough to have a day. With several, the newest project. */
  glance(space: SpaceContext): Promise<CoachGlance | undefined>;
  /** One message into the single coach thread (creates it when needed), exactly like `POST /api/personal-coach/session` with `thread: true`. `clientId` makes a repeat land once. */
  say(space: SpaceContext, input: { text: string; clientId: string; timeZone?: string }): Promise<{ sessionId: string; startError?: string }>;
  /** Presses one button of a card, exactly like `POST /api/personal-coach/outreach/:id/action` (including resolving the host notice). */
  act(space: SpaceContext, input: { cardId: string; actionId: string }): Promise<{ status: "done" | "answered" | "stale"; message?: string }>;
  /** Marks one of today's items done or open again, exactly like the Today page does it for a task and for a practice (routine). */
  mark(space: SpaceContext, input: { kind: "task" | "practice"; id: string; done: boolean }): Promise<void>;
}

export const COACH_COMPANION = serverServiceKey<CoachCompanion>("personal-coach.companion");

export interface CoachCompanionDeps {
  coach: PersonalCoachService;
  projects(space: SpaceContext): Promise<readonly Project[]>;
  isCoachProject(project: Project): boolean;
  sessions(space: SpaceContext): Pick<SessionService, "list">;
  /** The session route's own flow, so a repeated message is told apart the same way. */
  launch: CoachLaunch;
  ensureCapabilities(space: SpaceContext, projectId: string): void | Promise<void>;
  /** What the routes do after a change: the earliest reminder may have moved. */
  changed(space: SpaceContext, projectId: string): Promise<void>;
  notices(): ReminderNotices | undefined;
  /** A disabled package shows and changes nothing, like its routes. */
  enabled(): boolean;
  now(): number;
}

const ITEMS_MAX = 20;
const CARDS_MAX = 6;
const DETAIL_MAX = 80;
const TEXT_MAX = 4000;
const CLIENT_ID = /^[A-Za-z0-9-]{8,64}$/;

const fail = (code: string, message: string): Error => Object.assign(new Error(message), { code });
const invalid = (message: string): Error => fail("invalid-input", message);

const clip = (value: string): string => value.length <= DETAIL_MAX ? value : `${value.slice(0, DETAIL_MAX - 1)}…`;

function sets(steps: CoachStep[] | undefined): string | undefined {
  const counted = steps?.find((step) => step.sets && step.reps);
  return counted ? `${counted.sets} x ${counted.reps}` : undefined;
}

/** Every item of the day, uncapped and in shown order, from the projection the Today page reads. */
function dayOf(store: CoachStore, nowMs: number) {
  const home = buildCoachHome(store, { now: nowMs, visible: 500 });
  const zone = home.profile.timeZone;
  const today = localDateAt(nowMs, zone);
  const item = (
    base: Pick<CoachTodayItem, "kind" | "id" | "title" | "done">,
    extra: { goalId?: string | undefined; steps?: CoachStep[] | undefined; minutes?: number | undefined; at?: number | undefined; held?: boolean },
  ): CoachTodayItem => {
    const detail = (extra.goalId ? home.goalTitles[extra.goalId] : undefined) ?? sets(extra.steps);
    return {
      ...base,
      ...(detail ? { detail: clip(detail) } : {}),
      ...(extra.minutes ? { minutes: extra.minutes } : {}),
      ...(extra.at !== undefined ? { at: extra.at } : {}),
      ...(extra.held && !base.done ? { held: true as const } : {}),
    };
  };
  // A task has a time only by its `dueAt`; `plannedFor` names the day.
  const timeOf = (dueAt: number | undefined): number | undefined =>
    dueAt !== undefined && localDateAt(dueAt, zone).key === today.key ? dueAt : undefined;
  const tasks = [...home.today.actions, ...home.today.done].map((task) => item(
    { kind: "task", id: task.id, title: task.title, done: task.status === "done" },
    { goalId: task.goalId, steps: task.steps, minutes: task.estimateMinutes, at: timeOf(task.dueAt), held: "held" in task && task.held !== undefined },
  ));
  const practices = home.today.routines
    // A skipped day is neither open nor done.
    .filter((due) => due.status !== "skipped")
    .map(({ routine, status, held }) => item(
      { kind: "practice", id: routine.id, title: routine.title, done: status === "done" },
      {
        goalId: routine.goalId, steps: routine.steps, minutes: routine.minutes, held: held !== undefined,
        at: routine.preferredMinuteOfDay === undefined ? undefined : localInstant(today, routine.preferredMinuteOfDay, zone),
      },
    ));
  const items = [...tasks, ...practices].sort((a, b) =>
    Number(a.done) - Number(b.done) || (a.at ?? Number.MAX_SAFE_INTEGER) - (b.at ?? Number.MAX_SAFE_INTEGER));
  return { home, items };
}

export function createCoachCompanion(deps: CoachCompanionDeps): CoachCompanion {
  /** The newest project the service accepts as the caller's Coach project. */
  const find = async (space: SpaceContext): Promise<Project | undefined> => {
    if (!deps.enabled()) return undefined;
    const rows = (await deps.projects(space)).filter((row) => deps.isCoachProject(row))
      .toSorted((a, b) => b.createdAt - a.createdAt);
    for (const row of rows) {
      try { return await deps.coach.coachProject(space, row.id); }
      catch (cause) { if ((cause as { code?: string }).code !== "not-found") throw cause; }
    }
    return undefined;
  };

  /** For what changes something: the project, its store and its agent tools, as a route call would have them. */
  const open = async (space: SpaceContext): Promise<{ projectId: string; store: CoachStore }> => {
    const project = await find(space);
    if (!project) throw coachProjectNotFound();
    const store = await deps.coach.forProject(space, project.id);
    await deps.ensureCapabilities(space, project.id);
    return { projectId: project.id, store };
  };

  return {
    async glance(space) {
      const project = await find(space);
      if (!project) return undefined;
      const store = await deps.coach.forProject(space, project.id);
      if (store.profile().onboardingState !== "complete") return undefined;
      const now = deps.now();
      const { home, items } = dayOf(store, now);
      const live = await liveThreadSession(store, deps.sessions(space), space, project.id);
      return {
        projectId: project.id,
        name: project.name,
        ...(live ? { sessionId: live.id } : {}),
        date: home.date,
        ring: { done: home.today.count.done, total: home.today.count.total },
        today: items.slice(0, ITEMS_MAX),
        overdue: home.attention.overdueTotal,
        cards: outreachCards(store, now).slice(0, CARDS_MAX).map((card) => ({
          id: card.id, title: card.title, body: card.body, at: card.at,
          actions: card.actions.map(({ id, title }) => ({ id, title })),
          ...(card.answered ? { answered: card.answered.message } : {}),
        })),
      };
    },

    async say(space, input) {
      const text = typeof input.text === "string" ? input.text.trim() : "";
      if (!text || text.length > TEXT_MAX) throw invalid(`text must be between 1 and ${TEXT_MAX} characters`);
      if (typeof input.clientId !== "string" || !CLIENT_ID.test(input.clientId)) throw invalid("clientId must be 8 to 64 letters, digits or dashes");
      const { projectId } = await open(space);
      const { sessionId, startError } = await deps.launch(space, projectId, {
        thread: true, text, clientId: input.clientId,
        ...(input.timeZone && isCoachTimeZone(input.timeZone) ? { timeZone: input.timeZone } : {}),
      });
      await deps.changed(space, projectId);
      return { sessionId, ...(startError ? { startError } : {}) };
    },

    async act(space, input) {
      if (typeof input.cardId !== "string" || !input.cardId) throw invalid("cardId is required");
      if (typeof input.actionId !== "string" || !input.actionId) throw invalid("actionId is required");
      const { projectId, store } = await open(space);
      const outcome = await pressOutreachCard({
        store, account: accountOf(space), projectId, outreachId: input.cardId,
        actionId: input.actionId, now: deps.now, notices: deps.notices,
      });
      await deps.changed(space, projectId);
      return { status: outcome.status, ...(outcome.message ? { message: outcome.message } : {}) };
    },

    async mark(space, input) {
      if (input.kind !== "task" && input.kind !== "practice") throw invalid("kind must be task or practice");
      if (typeof input.id !== "string" || !input.id) throw invalid("id is required");
      if (typeof input.done !== "boolean") throw invalid("done must be a boolean");
      const { projectId, store } = await open(space);
      const { home, items } = dayOf(store, deps.now());
      const found = items.find((one) => one.kind === input.kind && one.id === input.id);
      if (!found) throw fail("not-found", "item not found");
      if (found.held) throw fail("conflict", "item is on hold");
      if (found.done === input.done) return;
      // The store calls of the page's tick and untick (`routes.ts`).
      if (input.kind === "task") {
        if (input.done) store.completeCommitment(input.id);
        else store.reopenCommitment(input.id, null);
      } else if (input.done) {
        store.setRoutineOccurrence({ routineId: input.id, dateKey: home.date, status: "done" });
      } else {
        store.clearRoutineOccurrence(input.id, home.date);
      }
      await deps.changed(space, projectId);
    },
  };
}
