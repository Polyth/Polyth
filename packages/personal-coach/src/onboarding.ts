import type {
  AgentCapabilityContributionRegistry,
  Disposable,
  JsonObject,
  SpaceContext,
  ToolExecutionContext,
} from "@polyth/contracts";
import type { CoachStore, CoachTone, CoachInitiative } from "./index.ts";
import { isCoachTimeZone } from "./home.ts";
import { DEFAULT_MORNING_MINUTE as DEFAULT_DAILY_MINUTE, DEFAULT_WEEKLY_DAY, DEFAULT_WEEKLY_MINUTE, configureMoments } from "./moments.ts";

export interface CoachScheduleTask {
  id: string;
  projectId: string;
  title?: string;
  enabled?: boolean;
  /** The person the task's runs act for; absent on tasks made before person ownership. */
  ownerUserId?: string;
  cadence?: {
    kind: string;
    expression?: string;
    timeZone?: string;
  };
}

export interface CoachReminderSettings {
  dailyCheckIn: {
    enabled: boolean;
    minuteOfDay: number;
  };
  weeklyReview: {
    enabled: boolean;
    day: number;
    minuteOfDay: number;
  };
  /** The evening wrap-up. Absent on input = leave the person's choice as it is. */
  eveningWrapUp?: {
    enabled: boolean;
    minuteOfDay: number;
  };
  timeZone: string;
}

export interface CoachOnboardingCapabilitySet {
  ids: string[];
  dispose(): void | Promise<void>;
}

// The titles earlier versions gave their Schedule tasks; only the one-time cleanup (`scheduleMigration.ts`) still reads them.
const DAILY_TITLE = "Coach · Daily check-in";
const WEEKLY_TITLE = "Coach · Weekly review";
const EVENING_TITLE = "Coach · Evening wrap-up";
const SEPARATOR = " · ";
const isTitle = (title: string | undefined, base: string): boolean =>
  title === base || (title?.startsWith(base + SEPARATOR) ?? false);
export const isDailyTitle = (title: string | undefined): boolean => isTitle(title, DAILY_TITLE);
export const isEveningTitle = (title: string | undefined): boolean => isTitle(title, EVENING_TITLE);
export const isCoachScheduleTitle = (title: string | undefined): boolean =>
  isTitle(title, DAILY_TITLE) || isTitle(title, WEEKLY_TITLE) || isTitle(title, EVENING_TITLE);

/** What the coach does after the intake: one plan, built from the person's own answers. */
export const PLAN_BUILDING = `Plan-building instruction (intake done, onboarding not complete):
1) Read coach_read_context: read about first - about.guards bound every goal, practice, step and easy version; do not ask again about what is already recorded in about, and neverAsk is closed for good. Then read the intake answers, the starting point, preferences and any existing goals.
intake.area is the domain the person picked (health, fitness, learning, career, interest, habit): design the goal, measure and steps typical for it; when absent, infer the domain from the goal text.
2) Propose exactly one goal with coach_propose_goal: a concrete title, the why taken from their motivation, targetAt 6 to 12 weeks ahead, and a measure (label, unit, baseline from their starting point, a realistic target) whenever a sensible number exists.
3) Propose 1 to 3 practices with coach_propose_routine that fit minutesPerDay, preferredTimes and days. Give each a preferredMinuteOfDay, minutes, 2 to 8 steps that fit the domain: timed (minutes), counted (reps plus a unit in the person's language that fits the planned number, e.g. "pages"; sets only for repeated rounds) or a plain action; a habit with nothing to time or count may have no steps. A step may carry a cue of at most 12 words. Give each practice an easy version no longer than a third of the time.
4) Design around the obstacles they named and the limits in about.guards: time means short and early; forget means anchoring the practice to something they already do, in the cue; pain means gentle, respect the guard, and suggest checking with a professional; unsure means a tiny concrete first step whose cue names exactly where to start.
5) Reply in at most 3 short sentences, in the person's language, and say that one button starts the plan. Ask exactly one question only if no plan is possible without it and it is not already answered in about.
6) Never call coach_finish_onboarding or coach_set_reminder in this step; the "Start the plan" button gives the consent.`;

const ONBOARDING = `Personal Coach onboarding is intentionally short. When coach_read_context reports onboardingState "new" or "started":
1. Start with one open question: what would the user like help making progress on? Read about first: respect its guards and do not ask again about what is already recorded there.
2. Ask only follow-up questions that materially change the plan, usually no more than 3-5 total.
3. Summarize what you understood: primary outcome, secondary concerns, and real constraints.
4. Use proposal tools for the first strategic goals/commitments/plan changes; do not silently create them.
5. Ask separately whether the user wants a daily check-in and a weekly review, including preferred local times. Never opt them in by assumption.
6. Call coach_finish_onboarding only after the user explicitly confirms those choices. If they decline reminders, pass false. Do not infer consent from silence.

A completed profile stays durable across disposable Coach chats; do not rerun onboarding unless the user asks to revisit setup.

When coach_read_context carries an intake with completedAt and onboardingState is not "complete", the person already answered the questions in the app: skip the steps above and follow the plan-building instruction below instead.

${PLAN_BUILDING}`;

const schema = (properties: JsonObject, required: string[] = []): JsonObject => ({
  type: "object",
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
});

const integer = (value: unknown, name: string, min: number, max: number): number => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw Object.assign(new Error(`${name} must be an integer from ${min} to ${max}`), { code: "invalid-input" });
  }
  return n;
};

const bool = (value: unknown, name: string): boolean => {
  if (typeof value !== "boolean") {
    throw Object.assign(new Error(`${name} must be explicitly true or false`), { code: "invalid-input" });
  }
  return value;
};

export function registerCoachOnboardingCapabilities(input: {
  registry: AgentCapabilityContributionRegistry;
  space: Pick<SpaceContext, "spaceId">;
  projectId: string;
  storeFor(ctx: ToolExecutionContext): Promise<CoachStore>;
  /** Re-read the project's next moment after its settings changed. */
  refresh?(ctx: ToolExecutionContext): void | Promise<void>;
}): CoachOnboardingCapabilitySet {
  const suffix = input.projectId.replace(/[^a-z0-9]/gi, "").toLowerCase().slice(-16) || "workspace";
  const registrations: Disposable[] = [];
  const ids: string[] = [];
  const register = (contribution: Parameters<AgentCapabilityContributionRegistry["register"]>[1]) => {
    ids.push(contribution.descriptor.id);
    registrations.push(input.registry.register("personal-coach", contribution));
  };
  const assertTarget = (ctx: ToolExecutionContext) => {
    if (ctx.projectId !== input.projectId || (ctx.spaceId && ctx.spaceId !== input.space.spaceId)) {
      throw Object.assign(new Error("Coach onboarding target mismatch"), { code: "forbidden" });
    }
  };

  register({
    descriptor: {
      id: `personal-coach.onboarding-${suffix}`,
      kind: "instruction",
      owner: "personal-coach",
      scope: "project",
      spaceId: input.space.spaceId,
      projectId: input.projectId,
      revision: "4",
      title: "Personal Coach onboarding",
      text: ONBOARDING,
    },
  });

  register({
    descriptor: {
      id: `personal-coach.finish-onboarding-${suffix}`,
      kind: "tool",
      owner: "personal-coach",
      scope: "project",
      spaceId: input.space.spaceId,
      projectId: input.projectId,
      revision: "1",
      name: "coach_finish_onboarding",
      description: "Finish Personal Coach setup after the user explicitly confirms coaching preferences and whether daily/weekly proactive check-ins are enabled. Never infer reminder consent.",
      trust: "workspace",
      mutating: true,
      inputSchema: schema({
        timeZone: { type: "string", description: "Confirmed IANA time zone" },
        tone: { type: "string", enum: ["supportive", "balanced", "direct"] },
        initiative: { type: "string", enum: ["reactive", "balanced", "proactive"] },
        challengeAssumptions: { type: "boolean" },
        dailyCheckIn: { type: "boolean", description: "Explicit user opt-in/out" },
        dailyMinuteOfDay: { type: "number", description: "Local minute 0-1439; required when dailyCheckIn is true" },
        weeklyReview: { type: "boolean", description: "Explicit user opt-in/out" },
        weeklyDay: { type: "number", description: "Sunday=0 through Saturday=6; required when weeklyReview is true" },
        weeklyMinuteOfDay: { type: "number", description: "Local minute 0-1439; required when weeklyReview is true" },
      }, ["timeZone", "dailyCheckIn", "weeklyReview"]),
    },
    execute: async (value, ctx) => {
      assertTarget(ctx);
      // First, so work with no acting person is refused before any reminder changes.
      const store = await input.storeFor(ctx);
      const timeZone = String(value.timeZone ?? "").trim();
      if (!isCoachTimeZone(timeZone)) {
        throw Object.assign(new Error("timeZone must be a valid IANA time zone"), { code: "invalid-input" });
      }
      const dailyCheckIn = bool(value.dailyCheckIn, "dailyCheckIn");
      const weeklyReview = bool(value.weeklyReview, "weeklyReview");
      const dailyMinute = dailyCheckIn
        ? integer(value.dailyMinuteOfDay, "dailyMinuteOfDay", 0, 1439)
        : DEFAULT_DAILY_MINUTE;
      const weeklyDay = weeklyReview
        ? integer(value.weeklyDay, "weeklyDay", 0, 6)
        : DEFAULT_WEEKLY_DAY;
      const weeklyMinute = weeklyReview
        ? integer(value.weeklyMinuteOfDay, "weeklyMinuteOfDay", 0, 1439)
        : DEFAULT_WEEKLY_MINUTE;
      const tone = value.tone === undefined ? undefined : String(value.tone) as CoachTone;
      const initiative = value.initiative === undefined ? undefined : String(value.initiative) as CoachInitiative;
      const challenge = value.challengeAssumptions === undefined
        ? undefined
        : bool(value.challengeAssumptions, "challengeAssumptions");

      if (!ctx.actorUserId) {
        throw Object.assign(new Error("Coach reminders belong to a person; this turn has none"), { code: "forbidden" });
      }
      configureMoments(store, {
        timeZone,
        dailyCheckIn: { enabled: dailyCheckIn, minuteOfDay: dailyMinute },
        weeklyReview: { enabled: weeklyReview, day: weeklyDay, minuteOfDay: weeklyMinute },
      });
      await input.refresh?.(ctx);

      const profile = store.updateProfile({
        timeZone,
        onboardingState: "complete",
        ...(tone !== undefined ? { tone } : {}),
        ...(initiative !== undefined ? { initiative } : {}),
        ...(challenge !== undefined ? { challengeAssumptions: challenge } : {}),
      });
      return {
        output: JSON.stringify({
          profile,
          reminders: {
            dailyCheckIn,
            weeklyReview,
          },
        }),
      };
    },
  });

  return {
    ids,
    async dispose() {
      for (const registration of registrations.toReversed()) await registration.dispose();
    },
  };
}
