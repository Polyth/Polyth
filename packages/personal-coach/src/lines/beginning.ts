/** Getting to know one another: seven questions, each with an answer that means "not now", then the first plan. */
import type { JsonObject } from "@polyth/contracts";
import type { CoachIntake } from "../intake.ts";
import type { CoachLine, CoachStore } from "../index.ts";
import { configureMoments, DEFAULT_EVENING_MINUTE, DEFAULT_MORNING_MINUTE, momentOf, quietAround } from "../moments.ts";
import { clock } from "../outreachCopy.ts";
import { question, replies, saidToday, tell, words, type LineAnswer, type LineContext, type LineOutcome } from "./core.ts";
import { restUnanswered } from "./health.ts";
import { clockIn, minutesIn, partOfDay, saysNothing } from "./understand.ts";

type Step = "goal" | "measure" | "health" | "minutes" | "hour";

const intakeOf = (store: CoachStore): CoachIntake => store.getIntake() ?? {};
const keep = (ctx: LineContext, patch: Partial<CoachIntake>): void => {
  ctx.store.setIntake({ ...intakeOf(ctx.store), ...patch, updatedAt: ctx.now });
};

/** The first question that has no answer yet. */
function missing(store: CoachStore): Step | undefined {
  const intake = intakeOf(store);
  if (!intake.goal?.trim()) return "goal";
  if (!intake.measure) return "measure";
  if (!intake.health) return "health";
  if (intake.minutesPerDay === undefined && !intake.inOwnWords?.minutes) return "minutes";
  if (!intake.preferredTimes?.length && !intake.inOwnWords?.hour) return "hour";
  return undefined;
}

function askGoal(ctx: LineContext, withPrivacy: boolean): void {
  const goals = replies(ctx, ["move", "goal.move"], ["sleep", "goal.sleep"], ["language", "goal.language"], ["unknown", "goal.unknown"]);
  question(ctx, "goal", words(ctx, "goal.q"), withPrivacy ? [...goals, ...replies(ctx, ["privacy", "goal.privacy", true])] : goals, { own: true });
}

function ask(ctx: LineContext, step: Step): void {
  const own = { own: true };
  if (step === "goal") askGoal(ctx, true);
  if (step === "measure") {
    // Ready answers only for a ready goal: for their own words there is nothing sensible to guess.
    const goal = ctx.store.lastLine(["goal-said"])?.data.reply;
    const fits = goal === "move" ? replies(ctx, ["walk", "measure.move.walk"], ["daily", "measure.move.daily"])
      : goal === "sleep" ? replies(ctx, ["time", "measure.sleep.time"], ["rested", "measure.sleep.rested"])
        : goal === "language" ? replies(ctx, ["talk", "measure.language.talk"], ["daily", "measure.language.daily"]) : [];
    question(ctx, step, words(ctx, "measure.q"), [...fits, ...replies(ctx, ["choose", "measure.choose"])], own);
  }
  if (step === "health") {
    question(ctx, step, words(ctx, "health.q"), replies(ctx, ["nothing", "health.nothing"], ["tell", "health.tell"], ["later", "health.later"]), own);
  }
  if (step === "minutes") {
    question(ctx, step, words(ctx, "minutes.q"),
      replies(ctx, ["5", "minutes.5"], ["15", "minutes.15"], ["30", "minutes.30"], ["unknown", "minutes.unknown"]), own);
  }
  if (step === "hour") {
    question(ctx, step, words(ctx, "hour.q"),
      replies(ctx, ["morning", "hour.morning"], ["midday", "hour.midday"], ["evening", "hour.evening"], ["any", "hour.any"]), own);
  }
}

/** The next question, or the word that the plan is being made. */
function goOn(ctx: LineContext): LineOutcome {
  const step = missing(ctx.store);
  if (step) { ask(ctx, step); return {}; }
  // Offered before all this was known: the plan now being made takes their place.
  for (const { id } of ctx.store.listProposals("pending")) ctx.store.setProposalStatus(id, "expired");
  return { planLine: tell(ctx, "plan", words(ctx, "plan")).id };
}

/** Starts, or goes on from the first question without an answer. `sending`: a plan request is on its way right now. */
export function begin(ctx: LineContext, input: { timeZone?: string; sending: boolean }): LineOutcome {
  const { store } = ctx;
  const profile = store.profile();
  if (profile.onboardingState === "complete") return {};
  if (profile.onboardingState === "new" || (input.timeZone && input.timeZone !== profile.timeZone)) {
    store.updateProfile({ onboardingState: "started", ...(input.timeZone ? { timeZone: input.timeZone } : {}) });
  }
  const open = store.openLine();
  if (open) {
    if (saidToday(ctx, open)) return {};
    // A past day shows no answers to press: the same is asked again today.
    store.closeLine(open.id);
    restUnanswered(store, open, ctx.now);
    if (open.step === "plan-failed") { sayPlanFailed(ctx); return {}; }
  }
  const last = store.lastLine(["plan", "plan-failed"]);
  if (!missing(store) && last) {
    // Said, and never sent: the server stopped in between.
    if (last.step === "plan" && last.data.sent !== true && !input.sending) sayPlanFailed(ctx);
    return {};
  }
  if (!store.lastLine()) tell(ctx, "hello", words(ctx, "hello"));
  return goOn(ctx);
}

export const sayPlanFailed = (ctx: LineContext): CoachLine =>
  question(ctx, "plan-failed", words(ctx, "plan.failed"), replies(ctx, ["again", "plan.again"]));

function takeHealth(ctx: LineContext, answer: LineAnswer): LineOutcome {
  const { store } = ctx;
  if (answer.reply === "tell") {
    question(ctx, "health-what", words(ctx, "health.what"), replies(ctx, ["later", "health.later", true]), { own: true });
    return {};
  }
  if (answer.reply === "later") {
    keep(ctx, { health: "later" });
    tell(ctx, "health-later", words(ctx, "health.saidLater"));
  } else if (answer.reply === "nothing" || saysNothing(answer.label)) {
    for (const view of store.aboutTopics()) {
      // What they told earlier is not undone by one tap.
      if ((view.topic === "injuries" || view.topic === "limits") && !view.facts.some(({ state }) => state !== "past")) store.setAboutTopic(view.topic, "nothing");
    }
    keep(ctx, { health: "nothing" });
    tell(ctx, "health-nothing", words(ctx, "health.saidNothing"));
  } else {
    store.rememberAbout({ topic: "limits", text: answer.label, source: "start" });
    keep(ctx, { health: "told" });
    tell(ctx, "health-told", words(ctx, "health.saidTold"));
  }
  return goOn(ctx);
}

const AREA = { move: "fitness", sleep: "health", language: "learning" } as const;

export function answerBeginning(ctx: LineContext, line: CoachLine, answer: LineAnswer): LineOutcome {
  const { store } = ctx;
  const { reply, label } = answer;
  const before = intakeOf(store);
  switch (line.step) {
    case "goal": {
      if (reply === "privacy") {
        tell(ctx, "privacy", words(ctx, "privacy"));
        askGoal(ctx, false);
        return {};
      }
      const area = AREA[reply as keyof typeof AREA];
      keep(ctx, { goal: label, ...(area ? { area } : {}) });
      return goOn(ctx);
    }
    case "measure":
      keep(ctx, { measure: label });
      return goOn(ctx);
    case "health":
    case "health-what":
      return takeHealth(ctx, answer);
    case "minutes": {
      const said = reply === "unknown" ? undefined : reply ? { minutes: Number(reply), exact: true } : minutesIn(label);
      if (said) keep(ctx, { minutesPerDay: said.minutes as CoachIntake["minutesPerDay"] });
      if (!said?.exact) keep(ctx, { inOwnWords: { ...before.inOwnWords, minutes: label } });
      return goOn(ctx);
    }
    case "hour": {
      const at = reply ? undefined : clockIn(label);
      const part = reply === "any" ? undefined : reply ?? (at === undefined ? undefined : partOfDay(at));
      if (part) keep(ctx, { preferredTimes: [part as NonNullable<CoachIntake["preferredTimes"]>[number]] });
      if (!reply || reply === "any") keep(ctx, { inOwnWords: { ...before.inOwnWords, hour: label } });
      return goOn(ctx);
    }
    case "plan-failed":
      return goOn(ctx);
    default:
      return takeHours(ctx, line, answer);
  }
}

// ---- after the plan has started ----

const askHours = (ctx: LineContext, text: string, data?: JsonObject): CoachLine =>
  question(ctx, "when", text, replies(ctx, ["morning", "when.morning"], ["evening", "when.evening"], ["never", "when.never"]),
    { own: true, ...(data ? { data } : {}) });

/** What the plan was started from, kept beside the question that follows (`book.ts` shows it as one entry). */
export interface PlanStarted { ids: string[]; at: number }

export function planStarted(store: CoachStore): PlanStarted | undefined {
  const kept = store.lastLine(["when"])?.data.plan as unknown as PlanStarted | undefined;
  return kept && Array.isArray(kept.ids) ? kept : undefined;
}

export const sayWhen = (ctx: LineContext, plan: PlanStarted): CoachLine => askHours(ctx, words(ctx, "when.q"), { plan: plan as unknown as JsonObject });

/** The only place of the beginning where the coach is allowed to write by itself. */
function takeHours(ctx: LineContext, line: CoachLine, { reply, label }: LineAnswer): LineOutcome {
  const { store } = ctx;
  const plan = line.data.plan as JsonObject | undefined;
  const at = reply === "morning" ? DEFAULT_MORNING_MINUTE : reply === "evening" ? DEFAULT_EVENING_MINUTE : reply ? undefined : clockIn(label);
  if (at === undefined && reply !== "never") {
    askHours(ctx, words(ctx, "when.unclear"), plan ? { plan } : undefined);
    return {};
  }
  const morning = at !== undefined && at < 12 * 60;
  const evening = at !== undefined && !morning;
  const { timeZone } = store.profile();
  const weekly = momentOf(store, "weekly");
  configureMoments(store, {
    timeZone,
    dailyCheckIn: { enabled: morning, minuteOfDay: morning ? at : DEFAULT_MORNING_MINUTE },
    eveningWrapUp: { enabled: evening, minuteOfDay: evening ? at : DEFAULT_EVENING_MINUTE },
    weeklyReview: { enabled: false, day: weekly.weekday ?? 0, minuteOfDay: weekly.minuteOfDay },
  });
  if (at === undefined) {
    store.setReminderPrefs({ practiceLeadMinutes: null });
    store.updateProfile({ rhythm: "off" });
    tell(ctx, "when-set", words(ctx, "when.saidNever"));
    return {};
  }
  const prefs = store.reminderPrefs();
  store.setReminderPrefs({
    enabled: true,
    ...(prefs.taskLeadMinutes === null ? { taskLeadMinutes: 10 } : {}),
    ...(prefs.practiceLeadMinutes === null ? { practiceLeadMinutes: 10 } : {}),
    quietHours: quietAround(prefs.quietHours, at),
  });
  store.updateProfile({ rhythm: "active" });
  const time = clock(at);
  tell(ctx, "when-set", reply === "morning" ? words(ctx, "when.saidMorning", { time }) : reply === "evening" ? words(ctx, "when.saidEvening", { time })
    : words(ctx, Math.floor(at / 60) === 11 ? "when.saidDailyEleven" : "when.saidDaily", { time }));
  return {};
}
