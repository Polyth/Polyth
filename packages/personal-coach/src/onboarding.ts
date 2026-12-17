import type {
  AgentCapabilityContributionRegistry,
  Disposable,
  JsonObject,
  SpaceContext,
  ToolExecutionContext,
} from "@polyth/contracts";
import type { CoachStore, CoachTone, CoachInitiative } from "./index.ts";
import { isCoachTimeZone } from "./home.ts";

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

export interface CoachScheduleService {
  list(projectId?: string): CoachScheduleTask[];
  create(input: {
    projectId: string;
    /** Runs act for this person, so Coach tools open THEIR data. */
    ownerUserId: string;
    prompt: string;
    cadence: { kind: "cron"; expression: string; timeZone: string };
    target: { mode: "new-session-per-run" };
    overlapPolicy: "skip";
    title: string;
    enabled: boolean;
  }): CoachScheduleTask;
  update(id: string, patch: {
    prompt?: string;
    cadence?: { kind: "cron"; expression: string; timeZone: string };
    target?: { mode: "new-session-per-run" };
    overlapPolicy?: "skip";
    title?: string;
    enabled?: boolean;
  }): CoachScheduleTask;
  setEnabled(id: string, enabled: boolean): CoachScheduleTask;
  remove(id: string): boolean;
  preview(cadence: { kind: "cron"; expression: string; timeZone: string }, count?: number): unknown;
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

const DAILY_TITLE = "Coach · Daily check-in";
const WEEKLY_TITLE = "Coach · Weekly review";
const EVENING_TITLE = "Coach · Evening wrap-up";
const SEPARATOR = " · ";

/** A reminder's title names its project ("Coach · Daily check-in · Morning"), so two
 * Coach projects are told apart in Schedule. Tasks are found by the fixed
 * prefix, not the name, so renaming a project never orphans them. */
const titleOf = (base: string, projectName?: string): string =>
  projectName?.trim() ? `${base}${SEPARATOR}${projectName.trim()}` : base;
const isTitle = (title: string | undefined, base: string): boolean =>
  title === base || (title?.startsWith(base + SEPARATOR) ?? false);
export const isCoachScheduleTitle = (title: string | undefined): boolean =>
  isTitle(title, DAILY_TITLE) || isTitle(title, WEEKLY_TITLE) || isTitle(title, EVENING_TITLE);
export const DEFAULT_EVENING_MINUTE = 21 * 60;
const DEFAULT_DAILY_MINUTE = 8 * 60;
const DEFAULT_WEEKLY_DAY = 0;
const DEFAULT_WEEKLY_MINUTE = 18 * 60;

const DAILY_PROMPT = `This is a user-enabled Personal Coach daily check-in. Call coach_read_context first. Keep the interaction short and practical. Ask for the user's current energy and focus only if they have not already provided them, then help identify one useful focus for today. Use coach_record_checkin only for values the user actually gives you. Do not invent state, create guilt, or turn this into a questionnaire.`;

const WEEKLY_PROMPT = `This is a user-enabled Personal Coach weekly review. Call coach_read_context first. Review the durable goals, commitments, recent check-ins, reflections, and evidence that actually exist. Summarize what changed, what seems to be working, and what may need adjustment. Use recentResults from the context (real numbers, feel, the person's own note, adjustments) as evidence and never invent numbers. Treat patterns as hypotheses. Any strategic goal, commitment, routine, or plan change you initiate must be created as a proposal for explicit user approval. After the user has participated and the review conclusions are established, persist one concise summary with coach_record_weekly_review. Create an insight only when there is real recent evidence, using coach_propose_insight with the supporting Coach event sequence numbers.`;

const EVENING_PROMPT = `This is a user-enabled Personal Coach evening wrap-up. Call coach_read_context first. In a few lines, say what got done today, using recentResults (real numbers, feel, the person's note) as evidence and never inventing numbers; and what is still open. Offer to move what is left to another day, only through the existing proposal tools and never silently. Do not set new goals. Stop after one exchange unless the person continues.`;

/** What the coach does after the intake: one plan, built from the person's own answers. */
export const PLAN_BUILDING = `Plan-building instruction (intake done, onboarding not complete):
1) Read coach_read_context: the intake answers, the starting point, preferences and any existing goals.
intake.area is the domain the person picked (health, fitness, learning, career, interest, habit): design the goal, measure and steps typical for it; when absent, infer the domain from the goal text.
2) Propose exactly one goal with coach_propose_goal: a concrete title, the why taken from their motivation, targetAt 6 to 12 weeks ahead, and a measure (label, unit, baseline from their starting point, a realistic target) whenever a sensible number exists.
3) Propose 1 to 3 practices with coach_propose_routine that fit minutesPerDay, preferredTimes and days. Give each a preferredMinuteOfDay, minutes, 2 to 8 steps that fit the domain: timed (minutes), counted (reps plus a unit in the person's language that fits the planned number, e.g. "pages"; sets only for repeated rounds) or a plain action; a habit with nothing to time or count may have no steps. A step may carry a cue of at most 12 words. Give each practice an easy version no longer than a third of the time.
4) Design around the obstacles they named: time means short and early; forget means anchoring the practice to something they already do, in the cue; pain means gentle, and suggest checking with a professional; unsure means a tiny concrete first step whose cue names exactly where to start.
5) Reply in at most 3 short sentences, in the person's language, and say that one button starts the plan. Ask exactly one question only if no plan is possible without it.
6) Never call coach_finish_onboarding or coach_set_reminder in this step; the "Start the plan" button gives the consent.`;

const ONBOARDING = `Personal Coach onboarding is intentionally short. When coach_read_context reports onboardingState "new" or "started":
1. Start with one open question: what would the user like help making progress on?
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

const clockCron = (minuteOfDay: number, day?: number): string => {
  const minute = minuteOfDay % 60;
  const hour = Math.floor(minuteOfDay / 60);
  return day === undefined ? `${minute} ${hour} * * *` : `${minute} ${hour} * * ${day}`;
};

function syncTask(
  schedule: CoachScheduleService,
  projectId: string,
  userId: string,
  baseTitle: string,
  projectName: string | undefined,
  enabled: boolean,
  prompt: string,
  expression: string,
  timeZone: string,
  masterEnabled: boolean,
): string | undefined {
  const title = titleOf(baseTitle, projectName);
  const titled = schedule.list(projectId).filter((task) => isTitle(task.title, baseTitle));
  // Tasks made before person ownership run with no acting person, which Coach
  // refuses, so configuring reminders replaces them instead of adopting them.
  for (const legacy of titled.filter((task) => !task.ownerUserId)) schedule.remove(legacy.id);
  const existing = titled.filter((task) => task.ownerUserId === userId);
  if (!enabled) {
    for (const task of existing) schedule.remove(task.id);
    return undefined;
  }
  const cadence = { kind: "cron" as const, expression, timeZone };
  // Preview goes through Schedule's executor validation path, catching bad
  // expressions/zones before any durable task is changed.
  schedule.preview(cadence, 2);
  const task = existing[0]
    ? schedule.update(existing[0].id, {
        prompt,
        cadence,
        target: { mode: "new-session-per-run" },
        overlapPolicy: "skip",
        title,
        enabled: masterEnabled,
      })
    : schedule.create({
        projectId,
        ownerUserId: userId,
        prompt,
        cadence,
        target: { mode: "new-session-per-run" },
        overlapPolicy: "skip",
        title,
        enabled: masterEnabled,
      });
  for (const duplicate of existing.slice(1)) schedule.remove(duplicate.id);
  return task.id;
}

function simpleCron(task: CoachScheduleTask | undefined): { minute: number; hour: number; day?: number } | undefined {
  if (task?.cadence?.kind !== "cron" || typeof task.cadence.expression !== "string") return undefined;
  const fields = task.cadence.expression.trim().split(/\s+/);
  if (fields.length !== 5) return undefined;
  const [minuteRaw, hourRaw, dom, month, dayRaw] = fields;
  if (!/^\d+$/.test(minuteRaw!) || !/^\d+$/.test(hourRaw!) || dom !== "*" || month !== "*") return undefined;
  const minute = Number(minuteRaw);
  const hour = Number(hourRaw);
  if (!Number.isInteger(minute) || minute < 0 || minute > 59 || !Number.isInteger(hour) || hour < 0 || hour > 23) return undefined;
  if (dayRaw === "*") return { minute, hour };
  if (/^[0-6]$/.test(dayRaw!)) return { minute, hour, day: Number(dayRaw) };
  return undefined;
}

/** Read only the two exact Schedule tasks owned by Personal Coach. Unknown or
 * manually-corrupted cadences fall back to safe defaults until the next save. */
export function readCoachReminders(
  schedule: CoachScheduleService,
  projectId: string,
  userId: string,
  timeZone: string,
  masterEnabled = true,
): CoachReminderSettings {
  const tasks = schedule.list(projectId).filter((task) => task.ownerUserId === userId);
  const daily = tasks.find((task) => isTitle(task.title, DAILY_TITLE));
  const weekly = tasks.find((task) => isTitle(task.title, WEEKLY_TITLE));
  const evening = tasks.find((task) => isTitle(task.title, EVENING_TITLE));
  // With the master switch off the tasks stay but are disabled, so the
  // person's choice is "the task exists"; with it on, "the task is enabled".
  const chosen = (task: CoachScheduleTask | undefined): boolean =>
    masterEnabled ? task?.enabled === true : task !== undefined;
  const eveningCron = simpleCron(evening);
  const dailyCron = simpleCron(daily);
  const weeklyCron = simpleCron(weekly);
  return {
    dailyCheckIn: {
      enabled: chosen(daily),
      minuteOfDay: dailyCron ? dailyCron.hour * 60 + dailyCron.minute : DEFAULT_DAILY_MINUTE,
    },
    weeklyReview: {
      enabled: chosen(weekly),
      day: weeklyCron?.day ?? DEFAULT_WEEKLY_DAY,
      minuteOfDay: weeklyCron ? weeklyCron.hour * 60 + weeklyCron.minute : DEFAULT_WEEKLY_MINUTE,
    },
    eveningWrapUp: {
      enabled: chosen(evening),
      minuteOfDay: eveningCron ? eveningCron.hour * 60 + eveningCron.minute : DEFAULT_EVENING_MINUTE,
    },
    timeZone,
  };
}

/** Enable or disable every scheduled chat of the person's Coach project to match
 * the master switch. A disabled task is kept, so the choice is remembered. */
export function applyCoachMasterSwitch(
  schedule: CoachScheduleService,
  projectId: string,
  userId: string,
  masterEnabled: boolean,
): void {
  for (const task of schedule.list(projectId)) {
    if (task.ownerUserId !== userId || !isCoachScheduleTitle(task.title)) continue;
    if ((task.enabled === true) !== masterEnabled) schedule.setEnabled(task.id, masterEnabled);
  }
}

/** Apply reminder preferences through the existing Schedule service. There is
 * no Coach timer and no LLM work on the idle path. */
export function configureCoachReminders(
  schedule: CoachScheduleService,
  projectId: string,
  userId: string,
  settings: CoachReminderSettings,
  projectName?: string,
  masterEnabled = true,
): { dailyTaskId?: string; weeklyTaskId?: string; eveningTaskId?: string } {
  if (!isCoachTimeZone(settings.timeZone)) {
    throw Object.assign(new Error("timeZone must be a valid IANA time zone"), { code: "invalid-input" });
  }
  const dailyEnabled = bool(settings.dailyCheckIn.enabled, "dailyCheckIn.enabled");
  const weeklyEnabled = bool(settings.weeklyReview.enabled, "weeklyReview.enabled");
  const dailyMinute = integer(settings.dailyCheckIn.minuteOfDay, "dailyCheckIn.minuteOfDay", 0, 1439);
  const weeklyDay = integer(settings.weeklyReview.day, "weeklyReview.day", 0, 6);
  const weeklyMinute = integer(settings.weeklyReview.minuteOfDay, "weeklyReview.minuteOfDay", 0, 1439);

  const dailyTaskId = syncTask(
    schedule,
    projectId,
    userId,
    DAILY_TITLE,
    projectName,
    dailyEnabled,
    DAILY_PROMPT,
    clockCron(dailyMinute),
    settings.timeZone,
    masterEnabled,
  );
  const weeklyTaskId = syncTask(
    schedule,
    projectId,
    userId,
    WEEKLY_TITLE,
    projectName,
    weeklyEnabled,
    WEEKLY_PROMPT,
    clockCron(weeklyMinute, weeklyDay),
    settings.timeZone,
    masterEnabled,
  );
  let eveningTaskId: string | undefined;
  if (settings.eveningWrapUp) {
    eveningTaskId = syncTask(
      schedule,
      projectId,
      userId,
      EVENING_TITLE,
      projectName,
      bool(settings.eveningWrapUp.enabled, "eveningWrapUp.enabled"),
      EVENING_PROMPT,
      clockCron(integer(settings.eveningWrapUp.minuteOfDay, "eveningWrapUp.minuteOfDay", 0, 1439)),
      settings.timeZone,
      masterEnabled,
    );
  } else {
    // The evening choice is left as it is, but it still follows the switch.
    for (const task of schedule.list(projectId)) {
      if (!masterEnabled && task.ownerUserId === userId && isTitle(task.title, EVENING_TITLE) && task.enabled === true) {
        schedule.setEnabled(task.id, false);
      }
    }
  }
  return {
    ...(dailyTaskId ? { dailyTaskId } : {}),
    ...(weeklyTaskId ? { weeklyTaskId } : {}),
    ...(eveningTaskId ? { eveningTaskId } : {}),
  };
}

/** Package disable is a hard boundary: cross-package scheduled work must not
 * keep running after the capabilities/instructions it depends on disappear.
 * We pause only the two exact tasks Coach itself owns on its internal project. */
export function pauseCoachSchedules(schedule: CoachScheduleService, projectId: string): number {
  let paused = 0;
  for (const task of schedule.list(projectId)) {
    if (!isCoachScheduleTitle(task.title) || task.enabled === false) continue;
    schedule.setEnabled(task.id, false);
    paused++;
  }
  return paused;
}

/** Coach tasks made before person ownership run as system work, which Coach
 * refuses. Pause them rather than letting them fail every day; each person
 * re-enables their own reminders in Coach settings. */
export function pauseUnownedCoachSchedules(schedule: CoachScheduleService, projectId: string): number {
  let paused = 0;
  for (const task of schedule.list(projectId)) {
    if (task.ownerUserId || !isCoachScheduleTitle(task.title) || task.enabled === false) continue;
    schedule.setEnabled(task.id, false);
    paused++;
  }
  return paused;
}

export function registerCoachOnboardingCapabilities(input: {
  registry: AgentCapabilityContributionRegistry;
  space: Pick<SpaceContext, "spaceId">;
  projectId: string;
  storeFor(ctx: ToolExecutionContext): Promise<CoachStore>;
  /** The project's current name, for the reminders' titles. */
  projectName?(ctx: ToolExecutionContext): Promise<string | undefined>;
  schedule(): CoachScheduleService | undefined;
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
      revision: "3",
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

      let reminders: { dailyTaskId?: string; weeklyTaskId?: string; eveningTaskId?: string } = {};
      const schedule = input.schedule();
      if ((dailyCheckIn || weeklyReview) && !schedule) {
        throw Object.assign(new Error("Schedule package is unavailable; Coach reminders were not enabled"), { code: "unavailable" });
      }
      if (schedule) {
        const userId = ctx.actorUserId;
        if (!userId) {
          throw Object.assign(new Error("Coach reminders belong to a person; this turn has none"), { code: "forbidden" });
        }
        reminders = configureCoachReminders(schedule, input.projectId, userId, {
          timeZone,
          dailyCheckIn: { enabled: dailyCheckIn, minuteOfDay: dailyMinute },
          weeklyReview: { enabled: weeklyReview, day: weeklyDay, minuteOfDay: weeklyMinute },
        }, await input.projectName?.(ctx), store.reminderPrefs().enabled);
      }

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
            ...reminders,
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

/**
 * Legacy adoption: Coach reminders of a person that targeted the hidden package
 * workspace are recreated for the adopting Coach project, then removed from
 * the workspace. `legacyProjectIds` must already be verified as this package's
 * workspaces in the person's Space. Idempotent: a re-run finds nothing left,
 * or recreates nothing that already exists, and never touches another
 * person's tasks.
 */
export function moveLegacyCoachReminders(
  schedule: CoachScheduleService,
  input: { userId: string; projectId: string; projectName?: string; legacyProjectIds: readonly string[] },
): number {
  let moved = 0;
  for (const legacyId of input.legacyProjectIds) {
    for (const task of schedule.list(legacyId)) {
      if (task.ownerUserId !== input.userId || !isCoachScheduleTitle(task.title)) continue;
      const isDaily = isTitle(task.title, DAILY_TITLE);
      const isEvening = isTitle(task.title, EVENING_TITLE);
      const base = isDaily ? DAILY_TITLE : isEvening ? EVENING_TITLE : WEEKLY_TITLE;
      const present = schedule.list(input.projectId)
        .some((other) => other.ownerUserId === input.userId && isTitle(other.title, base));
      const cadence = task.cadence;
      if (!present && cadence?.kind === "cron" && typeof cadence.expression === "string" && cadence.timeZone) {
        schedule.create({
          projectId: input.projectId,
          ownerUserId: input.userId,
          prompt: isDaily ? DAILY_PROMPT : isEvening ? EVENING_PROMPT : WEEKLY_PROMPT,
          cadence: { kind: "cron", expression: cadence.expression, timeZone: cadence.timeZone },
          target: { mode: "new-session-per-run" },
          overlapPolicy: "skip",
          title: titleOf(base, input.projectName),
          enabled: task.enabled === true,
        });
        moved++;
      }
      schedule.remove(task.id);
    }
  }
  return moved;
}
