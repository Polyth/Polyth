import { noLoad } from "./holds.ts";
import { buildCoachHome, localDateAt, shiftLocalDate } from "./home.ts";
import type { CoachCommitment, CoachEvent, CoachPracticeResult, CoachRoutine, CoachStore } from "./index.ts";
import { weekHeadline } from "./weeks.ts";
import { resultItem, resultMeasure } from "./results.ts";
import { isAboutGuardTopic } from "./about.ts";

export const COACH_CONTEXT_MAX_CHARS = 12_000;

const clip = (value: string | undefined, max: number): string | undefined => {
  if (!value) return undefined;
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
};

const MOOD_WORDS = ["low", "okay", "good", "great"] as const;
// A mood check-in stores energy = focus = [1, 3, 4, 5][mood - 1].
const moodOf = (energy: number): (typeof MOOD_WORDS)[number] => energy <= 1 ? "low" : energy === 3 ? "okay" : energy === 4 ? "good" : "great";

const commitmentFact = (item: CoachCommitment & { held?: { reason: string; since: number; scope: "today" | "until_better" } }) => ({
  id: item.id,
  goalId: item.goalId,
  title: clip(item.title, 240),
  plannedFor: item.plannedFor,
  dueAt: item.dueAt,
  estimateMinutes: item.estimateMinutes,
  reminder: item.reminder,
  ...(item.held ? { held: item.held } : {}),
});

const practiceFact = (practice: CoachRoutine) => ({
  id: practice.id,
  goalId: practice.goalId,
  title: clip(practice.title, 240),
  cadence: practice.cadence,
  preferredMinuteOfDay: practice.preferredMinuteOfDay,
  minutes: practice.minutes,
  steps: practice.steps?.map((step) => ({ title: clip(step.title, 80), minutes: step.minutes, sets: step.sets, reps: step.reps, unit: step.unit })),
  easy: practice.easy,
});

const RECENT_RESULT_DAYS = 7;
const RECENT_RESULTS_MAX = 20;
const RECENT_RESULTS_REDUCED = 5;

const resultFact = (store: CoachStore, result: CoachPracticeResult) => {
  const measure = resultMeasure(store, result);
  return {
    date: result.date,
    kind: result.kind,
    itemId: result.itemId,
    title: clip(resultItem(store, result.kind, result.itemId)?.title, 120),
    outcome: result.outcome,
    feel: result.feel,
    note: clip(result.note, 200),
    measure: measure ? { label: measure.label, unit: measure.unit, value: measure.value } : undefined,
    adjustment: result.adjustment ? { title: result.adjustment.title, from: result.adjustment.from, to: result.adjustment.to } : undefined,
  };
};

const compactEvent = (event: CoachEvent) => ({
  seq: event.seq,
  type: event.eventType,
  entity: `${event.entityType}:${event.entityId}`,
  at: event.createdAt,
  payload: clip(JSON.stringify(event.payload), 320),
});

/**
 * Small durable-state snapshot injected when a Coach session is created and
 * returned by the read-context tool. Old history stays queryable through
 * focused tools instead of living in every prompt.
 */
const OUTREACH_DAYS = 7;

const ABOUT_KNOWN_MAX = 25;
const ASK_DAY_MS = 20 * 3_600_000;

/** What the coach knows about the person, bounded for the agent context. */
function aboutContext(store: CoachStore, nowMs: number) {
  const views = store.aboutTopics();
  const active = store.listAbout().filter((fact) => fact.state === "now" || fact.state === "asked");
  const guards = active
    .filter((fact) => isAboutGuardTopic(fact.topic))
    .map((fact) => ({
      id: fact.id,
      topic: fact.topic,
      text: fact.text,
      ...(fact.avoid ? { avoid: fact.avoid } : {}),
      ...(fact.since ? { since: fact.since } : {}),
      ...(fact.state === "asked" ? { pending: true } : {}),
    }));
  const known = active
    .filter((fact) => !isAboutGuardTopic(fact.topic))
    .slice(0, ABOUT_KNOWN_MAX)
    .map((fact) => ({
      id: fact.id,
      topic: fact.topic,
      text: fact.text,
      ...(fact.since ? { since: fact.since } : {}),
      ...(fact.state === "asked" ? { pending: true } : {}),
    }));
  return {
    guards,
    known,
    notTalkedAbout: views.filter((view) => view.state === "open").map((view) => view.topic),
    nothing: views.filter((view) => view.state === "nothing").map((view) => view.topic),
    neverAsk: views.filter((view) => view.state === "never").map((view) => view.topic),
    askedInLast20h: store.listAsks({ sinceMs: nowMs - ASK_DAY_MS, limit: 1 }).length > 0,
  };
}

/** Sent, held and dropped outreach of the last 7 days, newest first. */
function recentOutreach(store: CoachStore, nowMs: number): Array<Record<string, unknown>> {
  return store.listOutreach({ sinceMs: nowMs - OUTREACH_DAYS * 24 * 3_600_000, limit: 20 }).map((row) => {
    const practice = row.routineId ? store.getRoutine(row.routineId)?.title : undefined;
    const days = typeof row.payload.days === "number" ? row.payload.days : undefined;
    return {
      kind: row.kind,
      at: row.sentAt ?? row.dueAt,
      status: row.status,
      ...(practice ? { practice: clip(practice, 120) } : {}),
      ...(days !== undefined ? { days } : {}),
      ...(row.action ? { action: row.action } : {}),
      ...(row.actedAt !== undefined ? { actedAt: row.actedAt } : {}),
    };
  });
}

export function buildCoachContext(
  store: CoachStore,
  opts: { now?: number; maxChars?: number } = {},
): string {
  const maxChars = Math.max(2_000, Math.min(opts.maxChars ?? COACH_CONTEXT_MAX_CHARS, COACH_CONTEXT_MAX_CHARS));
  const intake = store.getIntake();
  const nowMs = opts.now ?? Date.now();
  const home = buildCoachHome(store, { ...(opts.now !== undefined ? { now: opts.now } : {}) });
  // Pain or a warning sign: named before anything else, in every size.
  const stop = noLoad(home.held);
  const state = {
    ...stop,
    schema: "polyth.personal-coach.context.v2",
    generatedAt: opts.now ?? Date.now(),
    date: home.date,
    reviewDue: home.reviewDue,
    preferences: {
      tone: home.profile.tone,
      initiative: home.profile.initiative,
      challengeAssumptions: home.profile.challengeAssumptions,
      timeZone: home.profile.timeZone,
      onboardingState: home.profile.onboardingState,
    },
    intake: intake ? {
      area: intake.area,
      goal: clip(intake.goal, 300),
      startingPoint: clip(intake.startingPoint, 300),
      minutesPerDay: intake.minutesPerDay,
      preferredTimes: intake.preferredTimes,
      days: intake.days,
      obstacles: intake.obstacles,
      obstacleNote: clip(intake.obstacleNote, 200),
      style: intake.style,
      motivation: clip(intake.motivation, 200),
      measure: clip(intake.measure, 300),
      health: intake.health === "later" ? "not answered, take the gentler plan" : intake.health,
      inOwnWords: intake.inOwnWords,
      completedAt: intake.completedAt,
    } : undefined,
    about: aboutContext(store, nowMs),
    rhythm: home.profile.rhythm,
    activeGoals: store.listGoals("active").slice(0, 6).map((goal) => ({
      id: goal.id,
      title: clip(goal.title, 240),
      desiredOutcome: clip(goal.desiredOutcome, 500),
      why: clip(goal.why, 500),
      // The user's visible concept is "primary goal", not a 1-3 number.
      primary: goal.priority === 3,
      targetAt: goal.targetAt,
      measure: goal.measure,
    })),
    week: home.week,
    // Today, overdue and upcoming stay separate here for the same reason they
    // are separate in the UI: a future commitment is not today's work, and the
    // model must not infer otherwise from a flattened list.
    today: {
      focusId: home.today.focus?.id,
      total: home.today.total,
      actions: home.today.actions.map(commitmentFact),
      routines: home.today.routines.map((due) => ({
        ...practiceFact(due.routine),
        status: due.status ?? "open",
        ...(due.held ? { held: due.held } : {}),
      })),
    },
    // The rest of the person's practices: with today's, all there are. One of them is changed, never doubled.
    otherPractices: store.listRoutines("active").filter(({ id }) => !home.today.routines.some((due) => due.routine.id === id)).map(practiceFact),
    // Resting because of health, also on days the practice is not due.
    held: home.held,
    attention: {
      overdueTotal: home.attention.overdueTotal,
      overdue: home.attention.overdue.map(commitmentFact),
      overloaded: home.attention.overloaded,
    },
    upcoming: {
      total: home.upcoming.total,
      next: home.upcoming.next ? commitmentFact(home.upcoming.next) : undefined,
      items: home.upcoming.items.map(commitmentFact),
    },
    pendingSuggestions: home.suggestionCount,
    // The newest weekly summary: headline numbers only (the cards are read through the Week screen).
    latestWeek: weekHeadline(store),
    recentResults: store.listPracticeResults({
      fromDate: shiftLocalDate(localDateAt(opts.now ?? Date.now(), home.profile.timeZone), -(RECENT_RESULT_DAYS - 1), home.profile.timeZone).key,
      limit: RECENT_RESULTS_MAX,
    }).map((result) => resultFact(store, result)),
    // What the coach wrote first in the last 7 days and how the person answered.
    recentOutreach: recentOutreach(store, opts.now ?? Date.now()),
    recentCheckIns: store.listCheckIns({ limit: 3 }).map((item) => item.kind === "mood"
      ? { mood: moodOf(item.energy), note: clip(item.note, 300), at: item.createdAt }
      : { energy: item.energy, focus: item.focus, note: clip(item.note, 300), at: item.createdAt }),
    acceptedInsights: store.listInsights("accepted").slice(0, 5).map((item) => ({
      id: item.id,
      statement: clip(item.statement, 600),
      confidence: item.confidence,
      evidence: item.evidence.slice(0, 8),
    })),
    recentReflections: store.listReflections(4).map((item) => ({
      kind: item.kind,
      text: clip(item.text, 900),
      at: item.createdAt,
    })),
    recentEvents: store.listEvents({ limit: 80 }).filter(({ entityType }) => entityType !== "line").slice(0, 16).map(compactEvent),
  };

  let text = JSON.stringify(state);
  if (text.length <= maxChars) return text;

  // Drop least-useful historical context before touching current state.
  const otherPractices = state.otherPractices.map(({ steps: _steps, easy: _easy, ...practice }) => practice);
  const reduced = {
    ...state,
    otherPractices,
    about: { ...state.about, known: state.about.known.slice(0, 10) },
    recentResults: state.recentResults.slice(0, RECENT_RESULTS_REDUCED),
    recentEvents: state.recentEvents.slice(0, 6),
    recentReflections: state.recentReflections.slice(0, 2),
    acceptedInsights: state.acceptedInsights.slice(0, 3),
  };
  text = JSON.stringify(reduced);
  if (text.length <= maxChars) return text;

  const minimal = {
    ...stop,
    schema: state.schema,
    generatedAt: state.generatedAt,
    date: state.date,
    reviewDue: state.reviewDue,
    preferences: state.preferences,
    // Guards bound every plan, so they survive even the smallest snapshot.
    about: {
      guards: state.about.guards,
      notTalkedAbout: state.about.notTalkedAbout,
      nothing: state.about.nothing,
      neverAsk: state.about.neverAsk,
      askedInLast20h: state.about.askedInLast20h,
    },
    activeGoals: state.activeGoals.slice(0, 3).map((goal) => ({
      id: goal.id,
      title: goal.title,
      primary: goal.primary,
      targetAt: goal.targetAt,
      measure: goal.measure,
    })),
    today: state.today,
    otherPractices,
  };
  text = JSON.stringify(minimal);
  if (text.length <= maxChars) return text;

  // Keep the hard budget and valid JSON even under an intentionally tiny
  // caller budget. Focused tools can retrieve the omitted records on demand.
  return JSON.stringify({
    ...stop,
    schema: state.schema,
    generatedAt: state.generatedAt,
    date: state.date,
    reviewDue: state.reviewDue,
    onboardingState: state.preferences.onboardingState,
    about: {
      guards: state.about.guards.map((fact) => ({
        id: fact.id,
        topic: fact.topic,
        text: fact.text.length <= 120 ? fact.text : `${fact.text.slice(0, 119)}…`,
        ...(fact.avoid ? { avoid: fact.avoid.length <= 120 ? fact.avoid : `${fact.avoid.slice(0, 119)}…` } : {}),
        ...(fact.since ? { since: fact.since } : {}),
      })),
    },
    held: state.held.slice(0, 20).map(({ id, title, reason, reviewOn }) => ({ id, title: clip(title, 80), reason, ...(reviewOn ? { reviewOn } : {}) })),
    activeGoalCount: state.activeGoals.length,
    todayCommitmentCount: state.today.total,
    omitted: true,
    hint: "Use Personal Coach tools to read focused current state.",
  });
}
