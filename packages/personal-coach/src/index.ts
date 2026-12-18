import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { JsonObject } from "@polyth/contracts";
import {
  unwrap, checkProposalPractice, parseEasy, parseMeasure, parseMinutes, parseSteps, readJson,
  type CoachEasyVersion, type CoachGoalMeasure, type CoachMeasureEntry, type CoachStep,
} from "./practice.ts";
import type { CoachIntake } from "./intake.ts";
import type { CoachFeel, CoachRunAmount, CoachRunOutcome } from "./runReply.ts";

export type { CoachEasyVersion, CoachGoalMeasure, CoachMeasureEntry, CoachStep } from "./practice.ts";
export type { CoachIntake, CoachIntakeArea, CoachIntakeObstacle } from "./intake.ts";

export type CoachTone = "supportive" | "balanced" | "direct";
export type CoachInitiative = "reactive" | "balanced" | "proactive";
export type CoachOnboardingState = "new" | "started" | "complete";
export type CoachAreaStatus = "active" | "archived";
export type CoachGoalStatus = "active" | "paused" | "completed" | "cancelled";
export type CoachMilestoneStatus = "open" | "done" | "cancelled";
export type CoachCommitmentStatus = "open" | "done" | "skipped" | "cancelled";
export type CoachRoutineStatus = "active" | "paused" | "archived";
export type CoachReflectionKind = "note" | "daily" | "weekly";
export type CoachInsightConfidence = "low" | "medium" | "high";
export type CoachInsightStatus = "candidate" | "accepted" | "rejected" | "expired";
export type CoachProposalType = "goal" | "commitment" | "routine" | "plan-change";
export type CoachProposalStatus = "pending" | "accepted" | "rejected" | "expired";
export type CoachSource = "user" | "agent" | "import";

export type CoachRoutineCadence =
  | { kind: "daily" }
  | { kind: "weekly"; days: number[] }
  | { kind: "interval"; everyDays: number };

export interface CoachProfile {
  tone: CoachTone;
  initiative: CoachInitiative;
  timeZone: string;
  challengeAssumptions: boolean;
  onboardingState: CoachOnboardingState;
  updatedAt: number;
  /** When setup was actually completed. The semantic anchor for "first weekly
   *  review is due"; editing tone/initiative/timezone must never move it. */
  onboardingCompletedAt?: number;
  /** How actively the coach leads. Absent on a profile that never consented. */
  rhythm?: CoachRhythm;
  /** When the person first tapped "Start the plan"; set once. */
  rhythmConsentAt?: number;
}

export type CoachRhythm = "active" | "moderate" | "off";

export interface CoachArea {
  id: string;
  title: string;
  status: CoachAreaStatus;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
}

export interface CoachGoal {
  id: string;
  areaId?: string;
  title: string;
  desiredOutcome?: string;
  why?: string;
  status: CoachGoalStatus;
  priority: 1 | 2 | 3;
  targetAt?: number;
  measure?: CoachGoalMeasure;
  createdAt: number;
  updatedAt: number;
}

export interface CoachMilestone {
  id: string;
  goalId: string;
  title: string;
  status: CoachMilestoneStatus;
  dueAt?: number;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
}

export type CoachReminderState = "pending" | "delivered" | "missed";

/** An optional plain notice on one commitment: no agent turn, no session. */
export interface CoachReminder {
  /** ISO-8601 instant, UTC. */
  at: string;
  state: CoachReminderState;
}

export interface CoachCommitment {
  id: string;
  goalId?: string;
  title: string;
  status: CoachCommitmentStatus;
  plannedFor?: number;
  dueAt?: number;
  estimateMinutes?: number;
  source: CoachSource;
  sourceSessionId?: string;
  completedAt?: number;
  lastReason?: string;
  steps?: CoachStep[];
  easy?: CoachEasyVersion;
  /** At most one; `null` unless the person (or the coach at their request) set it. */
  reminder: CoachReminder | null;
  createdAt: number;
  updatedAt: number;
}

/** What a reschedule answers: `reminderCleared` only when it removed a pending reminder. */
export type CoachRescheduleResult = CoachCommitment & { reminderCleared?: true };

export interface CoachDueReminder {
  commitment: CoachCommitment;
  /** `reminder.at` as epoch milliseconds. */
  atMs: number;
}

export interface CoachRoutine {
  id: string;
  goalId?: string;
  title: string;
  cadence: CoachRoutineCadence;
  preferredMinuteOfDay?: number;
  minutes?: number;
  steps?: CoachStep[];
  easy?: CoachEasyVersion;
  status: CoachRoutineStatus;
  createdAt: number;
  updatedAt: number;
}

export type CoachOccurrenceStatus = "done" | "skipped";

/** One acted-on routine day. Rows exist only for days the user actually
 *  resolved — a routine never materializes an infinite future task list. */
export interface CoachRoutineOccurrence {
  routineId: string;
  /** Local calendar day in the Coach time zone, `YYYY-MM-DD`. */
  dateKey: string;
  status: CoachOccurrenceStatus;
  reason?: string;
  createdAt: number;
}

export type CoachCheckInKind = "full" | "mood";

export interface CoachCheckIn {
  id: string;
  kind: CoachCheckInKind;
  energy: number;
  focus: number;
  note?: string;
  createdAt: number;
}

export interface CoachReflection {
  id: string;
  kind: CoachReflectionKind;
  text: string;
  sourceSessionId?: string;
  createdAt: number;
}

export interface CoachInsightEvidence {
  eventSeq: number;
}

export interface CoachInsight {
  id: string;
  statement: string;
  confidence: CoachInsightConfidence;
  evidence: CoachInsightEvidence[];
  status: CoachInsightStatus;
  createdAt: number;
  updatedAt: number;
}

export interface CoachProposal {
  id: string;
  type: CoachProposalType;
  payload: JsonObject;
  reason?: string;
  status: CoachProposalStatus;
  sourceSessionId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface CoachEvent {
  seq: number;
  eventType: string;
  entityType: string;
  entityId: string;
  payload: JsonObject;
  createdAt: number;
}

/** A half-open local-day window in epoch milliseconds. */
export interface CoachDayWindow {
  start: number;
  end: number;
}

/**
 * Semantic buckets for open commitments. These are different concepts, not
 * filters over one list: `overdue` is replanning work, `today` is what the day
 * actually holds, `upcoming` is future or deliberately unscheduled work.
 * A commitment belongs to exactly one bucket.
 */
export type CoachCommitmentBucket = "overdue" | "today" | "upcoming";

/** One calendar account of one source, e.g. `{ sourceId: "google", accountId: "…" }`. */
export interface CoachCalendarSelection { sourceId: string; accountId: string }

/** At most this many calendar accounts per Coach project. */
export const COACH_CALENDARS_MAX = 4;

/** The lead choices for a task's default reminder, in minutes before its time. */
export const COACH_TASK_LEAD_MINUTES: readonly number[] = [0, 5, 10, 15, 30, 60, 120];
/** The lead choices for a practice reminder. */
export const COACH_PRACTICE_LEAD_MINUTES: readonly number[] = [0, 5, 10, 15, 30, 60];

/** The person's standing reminder choices (configuration, kept across a data reset). */
export interface CoachReminderPrefs {
  /** Master switch: off holds every scheduled chat and every task notice. */
  enabled: boolean;
  /** Reminder set when a task first gets a time; `null` = none. */
  taskLeadMinutes: number | null;
  /** Practice reminder lead; `null` = no practice notices. */
  practiceLeadMinutes: number | null;
  /** Task notices inside this local window wait for its end; may wrap midnight. */
  quietHours: { startMinute: number; endMinute: number } | null;
}


/** One practice result: one row per item per local day (`results.ts` turns it into the DTO). */
export interface CoachPracticeResult {
  id: string;
  kind: "routine" | "commitment";
  itemId: string;
  date: string;
  outcome: CoachRunOutcome;
  stepsDone?: number;
  stepsTotal?: number;
  activeSeconds?: number;
  feel?: CoachFeel;
  note?: string;
  measureEntryId?: string;
  offerState?: "accepted" | "declined";
  adjustment?: { stepIndex?: number; title: string; from: CoachRunAmount; to: CoachRunAmount };
  createdAt: number;
  updatedAt: number;
}

/** One built weekly summary (`weeks.ts`); `payload` is the card set, kept as it was built. */
export interface CoachWeekRecord {
  id: string;
  /** The local ISO week in the profile time zone, `YYYY-Www`. */
  weekKey: string;
  payload: JsonObject;
  createdAt: number;
  acceptedAt?: number;
}

export type CoachOutreachKind = "after-skip" | "easy-later" | "silence" | "morning" | "evening" | "weekly";
/** The coach moments a person can switch on (`moments.ts`); each is also an outreach kind. */
export type CoachMomentKind = "morning" | "evening" | "weekly";

/** One moment's setting. `weekday` (0 = Sunday) only for `weekly`. */
export interface CoachMoment {
  kind: CoachMomentKind;
  enabled: boolean;
  minuteOfDay: number;
  weekday?: number;
}
export type CoachOutreachStatus = "pending" | "sent" | "held" | "dropped";

/** One coach-initiated message and what became of it (`outreach.ts`). */
export interface CoachOutreach {
  id: string;
  kind: CoachOutreachKind;
  key: string;
  routineId?: string;
  dateKey: string;
  dueAt: number;
  status: CoachOutreachStatus;
  reason?: string;
  payload: JsonObject;
  sentAt?: number;
  expiresAt?: number;
  action?: string;
  actedAt?: number;
  outcomeMessage?: string;
}

export interface CoachStore {
  revision(): number;
  profile(): CoachProfile;
  updateProfile(patch: Partial<Pick<CoachProfile, "tone" | "initiative" | "timeZone" | "challengeAssumptions" | "onboardingState" | "rhythm">>): CoachProfile;
  /** The person's intake answers, or `null` before the first save. Bookkeeping: no revision, no event. */
  getIntake(): CoachIntake | null;
  /** Replace the stored intake. The caller (`intake.ts`) validates and merges. */
  setIntake(intake: CoachIntake): CoachIntake;
  /** The calendar accounts the person chose to plan around (Calendars in the
   * README); empty = the feature is off. Not a coach event: it bumps no revision. */
  calendars(): CoachCalendarSelection[];
  setCalendars(selected: CoachCalendarSelection[]): CoachCalendarSelection[];
  /** The person's reminder preferences. Bookkeeping like the calendars: no revision, no event. */
  reminderPrefs(): CoachReminderPrefs;
  /** Change only the given fields; an invalid value is `invalid-input`. */
  setReminderPrefs(patch: { enabled?: unknown; taskLeadMinutes?: unknown; practiceLeadMinutes?: unknown; quietHours?: unknown }): CoachReminderPrefs;
  /** Practice notice bookkeeping: one row per routine and local day. */
  getPracticeNotice(routineId: string, dateKey: string): { state: "delivered" | "missed"; at: number } | undefined;
  markPracticeNotice(routineId: string, dateKey: string, state: "delivered" | "missed"): boolean;
  /** Practice notices delivered inside `window` (a coach message of that day). */
  countPracticeNoticesDelivered(window: CoachDayWindow): number;
  /** Task reminders delivered inside `window`. */
  countRemindersDelivered(window: CoachDayWindow): number;

  /** Outreach bookkeeping (stage 3): bookkeeping like the notices, no revision, no event. */
  getOutreach(id: string): CoachOutreach | undefined;
  findOutreachByKey(key: string): CoachOutreach | undefined;
  /** Newest first. */
  listOutreach(input?: { kind?: CoachOutreachKind; dateKey?: string; sinceMs?: number; status?: CoachOutreachStatus; limit?: number }): CoachOutreach[];
  /** Insert by unique `key`; an existing row is returned with `created: false`. */
  createOutreach(input: {
    kind: CoachOutreachKind; key: string; routineId?: string; dateKey: string; dueAt: number;
    status?: CoachOutreachStatus; reason?: string; payload?: JsonObject; sentAt?: number; expiresAt?: number;
  }): { row: CoachOutreach; created: boolean };
  /** Move a row to a new state (`sent` stamps `sentAt`). */
  markOutreach(id: string, patch: { status: CoachOutreachStatus; reason?: string | null; sentAt?: number }): CoachOutreach | undefined;
  /** The first answer wins: true only for the press that set `action`. */
  answerOutreach(id: string, input: { action: string; message: string }): boolean;
  /** The stored moment settings (`coach_moments`); a moment never saved has no row. Bookkeeping: no revision, no event. */
  moments(): CoachMoment[];
  /** Insert or replace one moment's setting; an invalid value is `invalid-input`. */
  setMoment(input: CoachMoment): CoachMoment;
  /** Whether the Schedule tasks of the earlier versions were moved here (`coach_kv['moments:migrated']`). */
  momentsMigrated(): boolean;
  markMomentsMigrated(): void;
  /** The week built for `weekKey`, if any. Bookkeeping: no revision, no event. */
  getWeekByKey(weekKey: string): CoachWeekRecord | undefined;
  getWeek(id: string): CoachWeekRecord | undefined;
  /** Newest first (by week, then creation). */
  listWeeks(limit?: number): CoachWeekRecord[];
  /** Insert the week once per `weekKey`: a second call returns the stored one (`created: false`). */
  createWeek(input: { weekKey: string; payload: JsonObject }): { week: CoachWeekRecord; created: boolean };
  /** Set `acceptedAt` once; a repeat keeps the first time. */
  acceptWeek(id: string): CoachWeekRecord;
  /** The newest person-made record, epoch ms; 0 when there is none. Chat messages are not here. */
  lastActivityAt(): number;
  /** The person's UI language as the widgets last reported it. Not reset. */
  locale(): string | undefined;
  setLocale(locale: string): void;
  /** Small string facts in `coach_kv` (phrase history). Not a mutation: no revision, no event. */
  kvGet(key: string): string | undefined;
  kvSet(key: string, value: string): void;

  /** Canonical "Ask Coach" session for this Space, or undefined when none has
   *  been established. Scheduled and other special-purpose sessions never
   *  become this target. */
  canonicalSessionId(): string | undefined;
  setCanonicalSessionId(sessionId: string | null): void;

  listAreas(): CoachArea[];
  getArea(id: string): CoachArea | undefined;
  createArea(input: { title: string; sortOrder?: number }): CoachArea;
  updateArea(id: string, patch: { title?: string; status?: CoachAreaStatus; sortOrder?: number }): CoachArea;

  listGoals(status?: CoachGoalStatus): CoachGoal[];
  getGoal(id: string): CoachGoal | undefined;
  createGoal(input: {
    areaId?: string;
    title: string;
    desiredOutcome?: string;
    why?: string;
    priority?: 1 | 2 | 3;
    targetAt?: number;
    measure?: unknown;
  }): CoachGoal;
  updateGoal(id: string, patch: {
    areaId?: string | null;
    title?: string;
    desiredOutcome?: string | null;
    why?: string | null;
    status?: CoachGoalStatus;
    priority?: 1 | 2 | 3;
    targetAt?: number | null;
    /** `null` clears the measure (logged entries are kept but `current` is hidden). */
    measure?: unknown;
  }): CoachGoal;
  /** Change the value of one logged entry (`not-found` for an unknown id). */
  updateMeasureEntry(entryId: string, value: unknown): CoachMeasureEntry;
  /** Remove one logged entry; unknown ids are ignored. */
  deleteMeasureEntry(entryId: string): void;
  getMeasureEntry(entryId: string): CoachMeasureEntry | undefined;

  getPracticeResult(id: string): CoachPracticeResult | undefined;
  findPracticeResult(kind: "routine" | "commitment", itemId: string, date: string): CoachPracticeResult | undefined;
  /** Newest date first. */
  listPracticeResults(input?: { kind?: "routine" | "commitment"; itemId?: string; fromDate?: string; toDate?: string; limit?: number }): CoachPracticeResult[];
  /** Upsert by (kind, itemId, date); feel, note, linked entry and offer state survive a re-post. */
  savePracticeResult(input: {
    kind: "routine" | "commitment"; itemId: string; date: string; outcome: CoachRunOutcome;
    stepsDone?: number; stepsTotal?: number; activeSeconds?: number;
  }): CoachPracticeResult;
  /** `null` clears a field. */
  updatePracticeResult(id: string, patch: {
    feel?: CoachFeel | null; note?: string | null; measureEntryId?: string | null;
    offerState?: "accepted" | "declined" | null; adjustment?: CoachPracticeResult["adjustment"] | null;
  }): CoachPracticeResult;
  deletePracticeResult(id: string): void;

  /** Log one value for a goal that has a measure (`no-measure` otherwise). */
  logMeasure(goalId: string, input: { value: unknown; note?: unknown }): { goal: CoachGoal; entry: CoachMeasureEntry };
  /** Newest first. */
  listMeasureEntries(goalId: string, limit?: number): CoachMeasureEntry[];
  /** Make one goal the user's primary goal, demoting any previous one. This is
   *  the only writer of the top priority band, so server ordering and the
   *  visible "Primary" control cannot drift apart. */
  setPrimaryGoal(id: string | null): CoachGoal | undefined;

  listMilestones(goalId: string): CoachMilestone[];
  createMilestone(input: { goalId: string; title: string; dueAt?: number; sortOrder?: number }): CoachMilestone;
  updateMilestone(id: string, patch: { title?: string; status?: CoachMilestoneStatus; dueAt?: number | null; sortOrder?: number }): CoachMilestone;

  listCommitments(query?: {
    status?: CoachCommitmentStatus;
    goalId?: string;
    from?: number;
    to?: number;
    limit?: number;
  }): CoachCommitment[];
  /** Bounded, indexed read of one semantic bucket, ordered primary-goal first
   *  then soonest. Home never loads the whole open working set to pick three. */
  listBucket(bucket: CoachCommitmentBucket, day: CoachDayWindow, limit: number): CoachCommitment[];
  /** Exact size of the same bucket, so the UI can show "+N" without the list. */
  countBucket(bucket: CoachCommitmentBucket, day: CoachDayWindow): number;
  getCommitment(id: string): CoachCommitment | undefined;
  createCommitment(input: {
    goalId?: string;
    title: string;
    plannedFor?: number;
    dueAt?: number;
    estimateMinutes?: number;
    source?: CoachSource;
    sourceSessionId?: string;
    steps?: unknown;
    easy?: unknown;
  }): CoachCommitment;
  /** `variant: "easy"` records `lastReason: "easy"`. */
  completeCommitment(id: string, variant?: "easy"): CoachCommitment;
  /** `dueAt` (when given) also sets (a number) or removes (`null`) the time on the new day. */
  rescheduleCommitment(id: string, plannedFor: number, reason?: string, dueAt?: number | null): CoachRescheduleResult;
  /** Undo a tick: a done or skipped commitment becomes open again (any other
   *  status is a `conflict`). A valid future `reminderAt` sets the reminder
   *  again; an invalid or past one is ignored. */
  reopenCommitment(id: string, reminderAt?: string | null): CoachCommitment;
  /** Edit an OPEN commitment; only the given fields change. A moved effective
   *  time carries a pending reminder along (cleared, and flagged, when the new
   *  moment is past). */
  updateCommitment(id: string, patch: {
    title?: string;
    estimateMinutes?: number | null;
    dueAt?: number | null;
    plannedFor?: number;
    goalId?: string | null;
  }): CoachRescheduleResult;
  /** Commitments completed inside `window`, newest first, and their exact count. */
  listDoneBetween(window: CoachDayWindow, limit: number): CoachCommitment[];
  countDoneBetween(window: CoachDayWindow): number;
  /** The chat recorded for one local day (`YYYY-MM-DD`), if any. */
  daySessionId(dayKey: string): string | undefined;
  setDaySessionId(dayKey: string, sessionId: string): void;
  /** The most recent day chats, newest day first. */
  listDaySessions(limit: number): Array<{ dayKey: string; sessionId: string }>;
  /** Set (replacing any earlier one, resetting delivered/missed) or clear (`null`) the
   *  reminder of an open or skipped commitment. A done or cancelled one is a `conflict`. */
  setReminder(id: string, at: string | null): CoachCommitment;
  /** The earliest pending reminder of a still-open commitment, if any. */
  nextReminder(): CoachDueReminder | undefined;
  /** Record that the notice for exactly this `at` went out / was too late to send. */
  markReminder(id: string, at: string, outcome: "delivered" | "missed"): boolean;
  skipCommitment(id: string, reason?: string): CoachCommitment;
  cancelCommitment(id: string, reason?: string): CoachCommitment;

  listRoutines(status?: CoachRoutineStatus): CoachRoutine[];
  getRoutine(id: string): CoachRoutine | undefined;
  createRoutine(input: {
    goalId?: string;
    title: string;
    cadence: CoachRoutineCadence;
    preferredMinuteOfDay?: number;
    minutes?: unknown;
    steps?: unknown;
    easy?: unknown;
  }): CoachRoutine;
  updateRoutine(id: string, patch: {
    goalId?: string | null;
    title?: string;
    cadence?: CoachRoutineCadence;
    preferredMinuteOfDay?: number | null;
    status?: CoachRoutineStatus;
    /** `null` clears. */
    minutes?: unknown;
    steps?: unknown;
    easy?: unknown;
  }): CoachRoutine;

  getRoutineOccurrence(routineId: string, dateKey: string): CoachRoutineOccurrence | undefined;
  /** Every resolved routine of one local day (at most one row per routine). */
  listOccurrencesForDay(dateKey: string): CoachRoutineOccurrence[];
  listRoutineOccurrences(input: { dateKeys?: readonly string[]; routineId?: string; limit?: number }): CoachRoutineOccurrence[];
  /** Resolve one routine day. Re-resolving the same day replaces its status
   *  rather than appending a second occurrence. */
  setRoutineOccurrence(input: {
    routineId: string;
    dateKey: string;
    status: CoachOccurrenceStatus;
    reason?: string;
    /** `tool`: the model's own tool wrote it; such a row is not the person's activity. */
    source?: "user" | "tool";
  }): CoachRoutineOccurrence;
  clearRoutineOccurrence(routineId: string, dateKey: string): void;

  /** `mood` (1..4) records a quick check-in: energy = focus = [1,3,4,5][mood-1]. */
  recordCheckIn(input: { energy?: number; focus?: number; note?: string; mood?: number }): CoachCheckIn;
  listCheckIns(input?: { since?: number; limit?: number }): CoachCheckIn[];

  recordReflection(input: { kind?: CoachReflectionKind; text: string; sourceSessionId?: string }): CoachReflection;
  listReflections(limit?: number): CoachReflection[];
  /** The person's one line about a local day (`day:<key>` note), or undefined. */
  dayReflection(dateKey: string): CoachReflection | undefined;
  /** Write (or replace) the person's one line about a local day; counts as person activity. */
  upsertDayReflection(dateKey: string, text: string): CoachReflection;

  createInsight(input: { statement: string; confidence: CoachInsightConfidence; evidence: CoachInsightEvidence[] }): CoachInsight;
  listInsights(status?: CoachInsightStatus): CoachInsight[];
  setInsightStatus(id: string, status: CoachInsightStatus): CoachInsight;

  createProposal(input: { type: CoachProposalType; payload: JsonObject; reason?: string; sourceSessionId?: string }): CoachProposal;
  listProposals(status?: CoachProposalStatus): CoachProposal[];
  countProposals(status: CoachProposalStatus): number;
  setProposalStatus(id: string, status: CoachProposalStatus): CoachProposal;

  listEvents(input?: { sinceSeq?: number; entityType?: string; entityId?: string; limit?: number }): CoachEvent[];
  close(): void;
}

const SCHEMA_VERSION = 12;
/** A reminder may be set at most this far ahead, and up to this much in the past (clock skew). */
const REMINDER_MAX_AHEAD_MS = 366 * 24 * 60 * 60 * 1000;
const REMINDER_SLACK_MS = 30_000;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const TITLE_MAX = 240;
const SHORT_TEXT_MAX = 2_000;
const REFLECTION_MAX = 8_000;
const TIME_ZONE_MAX = 96;
const REASON_MAX = 500;
const LIMIT_MAX = 500;

const err = (code: string, message: string): Error => Object.assign(new Error(message), { code });

const requiredText = (value: unknown, name: string, max = TITLE_MAX): string => {
  if (typeof value !== "string" || !value.trim()) throw err("invalid-input", `${name} is required`);
  const text = value.trim();
  if (text.length > max) throw err("invalid-input", `${name} exceeds ${max} characters`);
  return text;
};

const optionalText = (value: unknown, name: string, max = SHORT_TEXT_MAX): string | undefined => {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw err("invalid-input", `${name} must be a string`);
  const text = value.trim();
  if (!text) return undefined;
  if (text.length > max) throw err("invalid-input", `${name} exceeds ${max} characters`);
  return text;
};

const optionalTime = (value: unknown, name: string): number | undefined => {
  if (value === undefined || value === null) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw err("invalid-input", `${name} must be a finite epoch millisecond value`);
  return Math.trunc(n);
};

const intRange = (value: unknown, name: string, min: number, max: number): number => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw err("invalid-input", `${name} must be an integer from ${min} to ${max}`);
  return n;
};

const enumValue = <T extends string>(value: unknown, name: string, values: readonly T[]): T => {
  if (typeof value !== "string" || !values.includes(value as T)) {
    throw err("invalid-input", `${name} must be one of: ${values.join(", ")}`);
  }
  return value as T;
};

const parseObject = (raw: string): JsonObject => JSON.parse(raw) as JsonObject;

const validateJsonObject = (value: JsonObject): JsonObject => {
  try {
    JSON.stringify(value);
  } catch {
    throw err("invalid-input", "payload must be JSON-serializable");
  }
  return value;
};

const validateCadence = (value: CoachRoutineCadence): CoachRoutineCadence => {
  if (!value || typeof value !== "object") throw err("invalid-input", "cadence is required");
  if (value.kind === "daily") return { kind: "daily" };
  if (value.kind === "interval") {
    return { kind: "interval", everyDays: intRange(value.everyDays, "everyDays", 1, 365) };
  }
  if (value.kind === "weekly") {
    if (!Array.isArray(value.days) || value.days.length === 0) throw err("invalid-input", "weekly cadence needs at least one day");
    const days = [...new Set(value.days.map((day) => intRange(day, "day", 0, 6)))].sort((a, b) => a - b);
    return { kind: "weekly", days };
  }
  throw err("invalid-input", "unsupported cadence kind");
};

const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;

const dateKeyOf = (value: unknown, name: string): string => {
  if (typeof value !== "string" || !DATE_KEY.test(value)) {
    throw err("invalid-input", `${name} must be a YYYY-MM-DD local date`);
  }
  return value;
};

/**
 * One SQL definition of the three semantic buckets, shared by the bounded list
 * and its exact count so a "+N more" badge can never disagree with the rows
 * above it. `COALESCE(due_at, planned_for)` is the effective time of a
 * commitment: a deadline outranks a plan, and an item with neither is
 * deliberately unscheduled rather than late.
 */
function bucketPredicate(
  bucket: CoachCommitmentBucket,
  day: CoachDayWindow,
): { where: string; args: number[] } {
  const start = optionalTime(day.start, "day.start")!;
  const end = optionalTime(day.end, "day.end")!;
  if (end <= start) throw err("invalid-input", "day window must end after it starts");
  const effective = "COALESCE(c.due_at, c.planned_for)";
  // Explicit NULL guards: SQL three-valued logic would otherwise turn
  // `NOT (… OR NULL)` into NULL and silently drop every commitment that has
  // only one of the two times set.
  const inDay = "((c.planned_for IS NOT NULL AND c.planned_for >= ? AND c.planned_for < ?)"
    + " OR (c.due_at IS NOT NULL AND c.due_at >= ? AND c.due_at < ?))";
  if (bucket === "overdue") {
    return { where: `c.status = 'open' AND ${effective} IS NOT NULL AND ${effective} < ?`, args: [start] };
  }
  if (bucket === "today") {
    return {
      where: `c.status = 'open' AND ${effective} >= ? AND ${inDay}`,
      args: [start, start, end, start, end],
    };
  }
  return {
    where: `c.status = 'open' AND (${effective} IS NULL OR (${effective} >= ? AND NOT ${inDay}))`,
    args: [start, start, end, start, end],
  };
}

interface ProfileRow {
  tone: string;
  initiative: string;
  time_zone: string;
  challenge_assumptions: number;
  onboarding_state: string;
  updated_at: number;
  onboarding_completed_at: number | null;
  rhythm: string | null;
  rhythm_consent_at: number | null;
}

interface OccurrenceRow {
  routine_id: string;
  date_key: string;
  status: string;
  reason: string | null;
  created_at: number;
}

interface AreaRow {
  id: string;
  title: string;
  status: string;
  sort_order: number;
  created_at: number;
  updated_at: number;
}

interface GoalRow {
  id: string;
  area_id: string | null;
  title: string;
  desired_outcome: string | null;
  why: string | null;
  status: string;
  priority: number;
  target_at: number | null;
  measure_label: string | null;
  measure_unit: string | null;
  measure_baseline: number | null;
  measure_target: number | null;
  created_at: number;
  updated_at: number;
}

interface PracticeResultRow {
  id: string; item_kind: "routine" | "commitment"; item_id: string; date_key: string; outcome: CoachRunOutcome;
  steps_done: number | null; steps_total: number | null; active_seconds: number | null; feel: CoachFeel | null;
  note: string | null; measure_entry_id: string | null; offer_state: "accepted" | "declined" | null;
  adjustment_json: string | null; created_at: number; updated_at: number;
}

interface MeasureEntryRow { id: string; goal_id: string; value: number; note: string | null; created_at: number }

interface MilestoneRow {
  id: string;
  goal_id: string;
  title: string;
  status: string;
  due_at: number | null;
  sort_order: number;
  created_at: number;
  updated_at: number;
}

interface CommitmentRow {
  id: string;
  goal_id: string | null;
  title: string;
  status: string;
  planned_for: number | null;
  due_at: number | null;
  estimate_minutes: number | null;
  source: string;
  source_session_id: string | null;
  completed_at: number | null;
  last_reason: string | null;
  reminder_at: string | null;
  reminder_delivered_at: string | null;
  reminder_missed_at: string | null;
  steps_json: string | null;
  easy_json: string | null;
  created_at: number;
  updated_at: number;
}

interface RoutineRow {
  id: string;
  goal_id: string | null;
  title: string;
  cadence: string;
  preferred_minute_of_day: number | null;
  minutes: number | null;
  steps_json: string | null;
  easy_json: string | null;
  status: string;
  created_at: number;
  updated_at: number;
}

interface CheckInRow { id: string; kind: string; energy: number; focus: number; note: string | null; created_at: number }
interface ReflectionRow { id: string; kind: string; text: string; source_session_id: string | null; created_at: number }
interface InsightRow { id: string; statement: string; confidence: string; evidence: string; status: string; created_at: number; updated_at: number }
interface ProposalRow { id: string; type: string; payload: string; reason: string | null; status: string; source_session_id: string | null; created_at: number; updated_at: number }
interface EventRow { seq: number; event_type: string; entity_type: string; entity_id: string; payload: string; created_at: number }

const profileOf = (r: ProfileRow): CoachProfile => ({
  tone: r.tone as CoachTone,
  initiative: r.initiative as CoachInitiative,
  timeZone: r.time_zone,
  challengeAssumptions: Boolean(r.challenge_assumptions),
  onboardingState: r.onboarding_state as CoachOnboardingState,
  updatedAt: Number(r.updated_at),
  ...(r.onboarding_completed_at !== null ? { onboardingCompletedAt: Number(r.onboarding_completed_at) } : {}),
  ...(r.rhythm === "active" || r.rhythm === "moderate" || r.rhythm === "off" ? { rhythm: r.rhythm } : {}),
  ...(r.rhythm_consent_at !== null && r.rhythm_consent_at !== undefined ? { rhythmConsentAt: Number(r.rhythm_consent_at) } : {}),
});

const occurrenceOf = (r: OccurrenceRow): CoachRoutineOccurrence => ({
  routineId: r.routine_id,
  dateKey: r.date_key,
  status: r.status as CoachOccurrenceStatus,
  ...(r.reason ? { reason: r.reason } : {}),
  createdAt: Number(r.created_at),
});

const areaOf = (r: AreaRow): CoachArea => ({ id: r.id, title: r.title, status: r.status as CoachAreaStatus, sortOrder: Number(r.sort_order), createdAt: Number(r.created_at), updatedAt: Number(r.updated_at) });
const measureOf = (r: GoalRow, latest?: { value: number; created_at: number }): CoachGoalMeasure | undefined => {
  if (r.measure_label === null || r.measure_baseline === null || r.measure_target === null) return undefined;
  return {
    label: r.measure_label,
    ...(r.measure_unit ? { unit: r.measure_unit } : {}),
    baseline: Number(r.measure_baseline),
    target: Number(r.measure_target),
    ...(latest ? { current: Number(latest.value), currentAt: Number(latest.created_at) } : {}),
  };
};
const goalOf = (r: GoalRow, latest?: { value: number; created_at: number }): CoachGoal => ({ id: r.id, ...(r.area_id ? { areaId: r.area_id } : {}), title: r.title, ...(r.desired_outcome ? { desiredOutcome: r.desired_outcome } : {}), ...(r.why ? { why: r.why } : {}), status: r.status as CoachGoalStatus, priority: Number(r.priority) as 1 | 2 | 3, ...(r.target_at !== null ? { targetAt: Number(r.target_at) } : {}), ...(measureOf(r, latest) ? { measure: measureOf(r, latest)! } : {}), createdAt: Number(r.created_at), updatedAt: Number(r.updated_at) });
const practiceResultOf = (r: PracticeResultRow): CoachPracticeResult => {
  const adjustment = r.adjustment_json ? readJson(r.adjustment_json, (value) => value as NonNullable<CoachPracticeResult["adjustment"]>) : undefined;
  return {
    id: r.id, kind: r.item_kind, itemId: r.item_id, date: r.date_key, outcome: r.outcome,
    ...(r.steps_done !== null ? { stepsDone: Number(r.steps_done) } : {}),
    ...(r.steps_total !== null ? { stepsTotal: Number(r.steps_total) } : {}),
    ...(r.active_seconds !== null ? { activeSeconds: Number(r.active_seconds) } : {}),
    ...(r.feel ? { feel: r.feel } : {}),
    ...(r.note ? { note: r.note } : {}),
    ...(r.measure_entry_id ? { measureEntryId: r.measure_entry_id } : {}),
    ...(r.offer_state ? { offerState: r.offer_state } : {}),
    ...(adjustment ? { adjustment } : {}),
    createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
  };
};
const measureEntryOf = (r: MeasureEntryRow): CoachMeasureEntry => ({ id: r.id, goalId: r.goal_id, value: Number(r.value), ...(r.note ? { note: r.note } : {}), createdAt: Number(r.created_at) });
const milestoneOf = (r: MilestoneRow): CoachMilestone => ({ id: r.id, goalId: r.goal_id, title: r.title, status: r.status as CoachMilestoneStatus, ...(r.due_at !== null ? { dueAt: Number(r.due_at) } : {}), sortOrder: Number(r.sort_order), createdAt: Number(r.created_at), updatedAt: Number(r.updated_at) });
interface OutreachRow {
  id: string; kind: CoachOutreachKind; key: string; routine_id: string | null; date_key: string; due_at: number;
  status: CoachOutreachStatus; reason: string | null; payload: string; sent_at: number | null; expires_at: number | null;
  action: string | null; acted_at: number | null; outcome_message: string | null;
}
const outreachOf = (r: OutreachRow): CoachOutreach => ({
  id: r.id, kind: r.kind, key: r.key,
  ...(r.routine_id !== null ? { routineId: r.routine_id } : {}),
  dateKey: r.date_key, dueAt: Number(r.due_at), status: r.status,
  ...(r.reason !== null ? { reason: r.reason } : {}),
  payload: parseObject(r.payload),
  ...(r.sent_at !== null ? { sentAt: Number(r.sent_at) } : {}),
  ...(r.expires_at !== null ? { expiresAt: Number(r.expires_at) } : {}),
  ...(r.action !== null ? { action: r.action } : {}),
  ...(r.acted_at !== null ? { actedAt: Number(r.acted_at) } : {}),
  ...(r.outcome_message !== null ? { outcomeMessage: r.outcome_message } : {}),
});

const reminderOf = (r: CommitmentRow): CoachReminder | null => r.reminder_at === null
  ? null
  : { at: r.reminder_at, state: r.reminder_delivered_at !== null ? "delivered" : r.reminder_missed_at !== null ? "missed" : "pending" };
const reminderPending = (r: CommitmentRow): boolean =>
  r.reminder_at !== null && r.reminder_delivered_at === null && r.reminder_missed_at === null;
const CLEAR_REMINDER_SQL = "reminder_at = NULL, reminder_delivered_at = NULL, reminder_missed_at = NULL";

const stepsEasyOf = (r: { steps_json: string | null; easy_json: string | null }): { steps?: CoachStep[]; easy?: CoachEasyVersion } => {
  const steps = readJson(r.steps_json, parseSteps);
  const easy = readJson(r.easy_json, parseEasy);
  return { ...(steps && steps.length > 0 ? { steps } : {}), ...(easy ? { easy } : {}) };
};
const commitmentOf = (r: CommitmentRow): CoachCommitment => ({ id: r.id, ...(r.goal_id ? { goalId: r.goal_id } : {}), title: r.title, status: r.status as CoachCommitmentStatus, ...(r.planned_for !== null ? { plannedFor: Number(r.planned_for) } : {}), ...(r.due_at !== null ? { dueAt: Number(r.due_at) } : {}), ...(r.estimate_minutes !== null ? { estimateMinutes: Number(r.estimate_minutes) } : {}), source: r.source as CoachSource, ...(r.source_session_id ? { sourceSessionId: r.source_session_id } : {}), ...(r.completed_at !== null ? { completedAt: Number(r.completed_at) } : {}), ...(r.last_reason ? { lastReason: r.last_reason } : {}), ...stepsEasyOf(r), reminder: reminderOf(r), createdAt: Number(r.created_at), updatedAt: Number(r.updated_at) });
const routineOf = (r: RoutineRow): CoachRoutine => ({ id: r.id, ...(r.goal_id ? { goalId: r.goal_id } : {}), title: r.title, cadence: JSON.parse(r.cadence) as CoachRoutineCadence, ...(r.preferred_minute_of_day !== null ? { preferredMinuteOfDay: Number(r.preferred_minute_of_day) } : {}), ...(r.minutes !== null && r.minutes !== undefined ? { minutes: Number(r.minutes) } : {}), ...stepsEasyOf(r), status: r.status as CoachRoutineStatus, createdAt: Number(r.created_at), updatedAt: Number(r.updated_at) });
const checkInOf = (r: CheckInRow): CoachCheckIn => ({ id: r.id, kind: r.kind === "mood" ? "mood" : "full", energy: Number(r.energy), focus: Number(r.focus), ...(r.note ? { note: r.note } : {}), createdAt: Number(r.created_at) });
const reflectionOf = (r: ReflectionRow): CoachReflection => ({ id: r.id, kind: r.kind as CoachReflectionKind, text: r.text, ...(r.source_session_id ? { sourceSessionId: r.source_session_id } : {}), createdAt: Number(r.created_at) });
const insightOf = (r: InsightRow): CoachInsight => ({ id: r.id, statement: r.statement, confidence: r.confidence as CoachInsightConfidence, evidence: JSON.parse(r.evidence) as CoachInsightEvidence[], status: r.status as CoachInsightStatus, createdAt: Number(r.created_at), updatedAt: Number(r.updated_at) });
interface WeekRow { id: string; week_key: string; payload: string; created_at: number; accepted_at: number | null }
const weekOf = (r: WeekRow): CoachWeekRecord => ({
  id: r.id, weekKey: r.week_key, payload: parseObject(r.payload), createdAt: Number(r.created_at),
  ...(r.accepted_at !== null ? { acceptedAt: Number(r.accepted_at) } : {}),
});

const proposalOf = (r: ProposalRow): CoachProposal => ({ id: r.id, type: r.type as CoachProposalType, payload: parseObject(r.payload), ...(r.reason ? { reason: r.reason } : {}), status: r.status as CoachProposalStatus, ...(r.source_session_id ? { sourceSessionId: r.source_session_id } : {}), createdAt: Number(r.created_at), updatedAt: Number(r.updated_at) });
const eventOf = (r: EventRow): CoachEvent => ({ seq: Number(r.seq), eventType: r.event_type, entityType: r.entity_type, entityId: r.entity_id, payload: parseObject(r.payload), createdAt: Number(r.created_at) });

export function createCoachStore(file: string, opts: { now?: () => number } = {}): CoachStore {
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  const now = opts.now ?? Date.now;
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");

  db.exec("PRAGMA busy_timeout = 2000");

  const version = Number((db.prepare("PRAGMA user_version").get() as unknown as { user_version: number }).user_version);
  if (version > SCHEMA_VERSION) {
    db.close();
    throw err("unsupported-schema", `coach database schema ${version} is newer than supported ${SCHEMA_VERSION}`);
  }
  if (version === 0) {
    db.exec(`
      CREATE TABLE coach_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        revision INTEGER NOT NULL
      );
      INSERT INTO coach_meta (id, revision) VALUES (1, 0);

      CREATE TABLE coach_profile (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        tone TEXT NOT NULL,
        initiative TEXT NOT NULL,
        time_zone TEXT NOT NULL,
        challenge_assumptions INTEGER NOT NULL,
        onboarding_state TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO coach_profile (id, tone, initiative, time_zone, challenge_assumptions, onboarding_state, updated_at)
        VALUES (1, 'balanced', 'balanced', 'UTC', 0, 'new', 0);

      CREATE TABLE coach_areas (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        sort_order INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE coach_goals (
        id TEXT PRIMARY KEY,
        area_id TEXT REFERENCES coach_areas(id) ON DELETE SET NULL,
        title TEXT NOT NULL,
        desired_outcome TEXT,
        why TEXT,
        status TEXT NOT NULL,
        priority INTEGER NOT NULL,
        target_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE coach_milestones (
        id TEXT PRIMARY KEY,
        goal_id TEXT NOT NULL REFERENCES coach_goals(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        due_at INTEGER,
        sort_order INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE coach_commitments (
        id TEXT PRIMARY KEY,
        goal_id TEXT REFERENCES coach_goals(id) ON DELETE SET NULL,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        planned_for INTEGER,
        due_at INTEGER,
        estimate_minutes INTEGER,
        source TEXT NOT NULL,
        source_session_id TEXT,
        completed_at INTEGER,
        last_reason TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE coach_routines (
        id TEXT PRIMARY KEY,
        goal_id TEXT REFERENCES coach_goals(id) ON DELETE SET NULL,
        title TEXT NOT NULL,
        cadence TEXT NOT NULL,
        preferred_minute_of_day INTEGER,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE coach_checkins (
        id TEXT PRIMARY KEY,
        energy INTEGER NOT NULL,
        focus INTEGER NOT NULL,
        note TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE coach_reflections (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        text TEXT NOT NULL,
        source_session_id TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE coach_insights (
        id TEXT PRIMARY KEY,
        statement TEXT NOT NULL,
        confidence TEXT NOT NULL,
        evidence TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE coach_proposals (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        payload TEXT NOT NULL,
        reason TEXT,
        status TEXT NOT NULL,
        source_session_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE coach_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        event_type TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX idx_coach_goals_status_priority ON coach_goals(status, priority, updated_at);
      CREATE INDEX idx_coach_commitments_status_planned ON coach_commitments(status, planned_for, created_at);
      CREATE INDEX idx_coach_routines_status ON coach_routines(status, updated_at);
      CREATE INDEX idx_coach_events_created ON coach_events(created_at, seq);
      CREATE INDEX idx_coach_events_entity ON coach_events(entity_type, entity_id, seq);
      PRAGMA user_version = 1;
    `);
  }

  // v1 -> v2. A fresh database runs the same step the upgrade path runs, so
  // "new install" and "existing install" converge on one schema. Additive
  // only: nothing is dropped and no row is rewritten except the backfill of an
  // anchor that previously had no column to live in.
  //
  // The proposal-application and plan tables were previously created ad hoc by
  // proposals.ts on every open. They move here so one module owns schema.
  if (version < 2) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(`
        ALTER TABLE coach_profile ADD COLUMN onboarding_completed_at INTEGER;
        ALTER TABLE coach_meta ADD COLUMN canonical_session_id TEXT;

        CREATE TABLE IF NOT EXISTS coach_routine_occurrences (
          routine_id TEXT NOT NULL REFERENCES coach_routines(id) ON DELETE CASCADE,
          date_key TEXT NOT NULL,
          status TEXT NOT NULL,
          reason TEXT,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (routine_id, date_key)
        );
        CREATE INDEX IF NOT EXISTS idx_coach_routine_occurrences_date
          ON coach_routine_occurrences(date_key, routine_id);

        CREATE TABLE IF NOT EXISTS coach_proposal_applications (
          proposal_id TEXT PRIMARY KEY REFERENCES coach_proposals(id) ON DELETE CASCADE,
          entity_type TEXT NOT NULL,
          entity_id TEXT NOT NULL,
          applied_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS coach_plans (
          id TEXT PRIMARY KEY,
          goal_id TEXT REFERENCES coach_goals(id) ON DELETE SET NULL,
          title TEXT NOT NULL,
          current_revision INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS coach_plan_revisions (
          plan_id TEXT NOT NULL REFERENCES coach_plans(id) ON DELETE CASCADE,
          revision INTEGER NOT NULL,
          summary TEXT NOT NULL,
          patch TEXT NOT NULL,
          source_proposal_id TEXT REFERENCES coach_proposals(id) ON DELETE SET NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (plan_id, revision)
        );
        CREATE INDEX IF NOT EXISTS idx_coach_plan_revisions_proposal
          ON coach_plan_revisions(source_proposal_id);

        -- Today / overdue / upcoming all order and filter on the effective
        -- time of a commitment. One expression index serves every bucket.
        CREATE INDEX IF NOT EXISTS idx_coach_commitments_open_when
          ON coach_commitments(status, COALESCE(due_at, planned_for), created_at);

        -- An already-onboarded Space has no recorded completion instant. Its
        -- last profile write is the closest honest approximation and is only
        -- ever used as the review anchor of last resort.
        UPDATE coach_profile
          SET onboarding_completed_at = updated_at
          WHERE onboarding_state = 'complete' AND updated_at > 0;

        PRAGMA user_version = 2;
      `);
      db.exec("COMMIT");
    } catch (cause) {
      try { db.exec("ROLLBACK"); } catch { /* preserve the original failure */ }
      db.close();
      throw cause;
    }
  }

  // v2 -> v3. Additive: an optional reminder on a commitment. An old row reads
  // as "no reminder".
  if (version < 3) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(`
        ALTER TABLE coach_commitments ADD COLUMN reminder_at TEXT;
        ALTER TABLE coach_commitments ADD COLUMN reminder_delivered_at TEXT;
        ALTER TABLE coach_commitments ADD COLUMN reminder_missed_at TEXT;
        CREATE INDEX IF NOT EXISTS idx_coach_commitments_reminder
          ON coach_commitments(reminder_at) WHERE reminder_at IS NOT NULL;
        PRAGMA user_version = 3;
      `);
      db.exec("COMMIT");
    } catch (cause) {
      try { db.exec("ROLLBACK"); } catch { /* preserve the original failure */ }
      db.close();
      throw cause;
    }
  }

  // v3 -> v4. Additive: the calendar accounts to plan around. An old store
  // has no rows, i.e. nothing selected.
  if (version < 4) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS coach_calendar_selection (
          position INTEGER PRIMARY KEY,
          source_id TEXT NOT NULL,
          account_id TEXT NOT NULL,
          UNIQUE (source_id, account_id)
        );
        PRAGMA user_version = 4;
      `);
      db.exec("COMMIT");
    } catch (cause) {
      try { db.exec("ROLLBACK"); } catch { /* preserve the original failure */ }
      db.close();
      throw cause;
    }
  }

  // v4 -> v5. Additive: the chat recorded for each local day, and an index so
  // "done today" is a range read rather than a scan.
  if (version < 5) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS coach_day_sessions (
          day_key TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_coach_commitments_completed
          ON coach_commitments(completed_at) WHERE completed_at IS NOT NULL;
        PRAGMA user_version = 5;
      `);
      db.exec("COMMIT");
    } catch (cause) {
      try { db.exec("ROLLBACK"); } catch { /* preserve the original failure */ }
      db.close();
      throw cause;
    }
  }

  // v5 -> v6. Additive: one row of reminder preferences. An old store reads as
  // the defaults (switch on, no default lead, no quiet hours).
  if (version < 6) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS coach_reminder_prefs (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          enabled INTEGER NOT NULL,
          task_lead_minutes INTEGER,
          quiet_start INTEGER,
          quiet_end INTEGER
        );
        INSERT OR IGNORE INTO coach_reminder_prefs (id, enabled) VALUES (1, 1);
        PRAGMA user_version = 6;
      `);
      db.exec("COMMIT");
    } catch (cause) {
      try { db.exec("ROLLBACK"); } catch { /* preserve the original failure */ }
      db.close();
      throw cause;
    }
  }

  // v6 -> v7. Additive: goal measures and their log, practice steps / easy
  // version / minutes, the intake answers, the rhythm consent, a check-in kind,
  // the practice lead and the practice notice ledger. An old row reads as
  // "none of these".
  // Idempotent ADD COLUMN: a store stepped back by hand (or a half-applied
  // older build) may already have some of the columns.
  const addColumn = (table: string, column: string, definition: string): void => {
    const have = (db.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{ name: string }>).some((c) => c.name === column);
    if (!have) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  };

  if (version < 7) {
    db.exec("BEGIN IMMEDIATE");
    try {
      addColumn("coach_goals", "measure_label", "TEXT");
      addColumn("coach_goals", "measure_unit", "TEXT");
      addColumn("coach_goals", "measure_baseline", "REAL");
      addColumn("coach_goals", "measure_target", "REAL");
      addColumn("coach_routines", "minutes", "INTEGER");
      addColumn("coach_routines", "steps_json", "TEXT");
      addColumn("coach_routines", "easy_json", "TEXT");
      addColumn("coach_commitments", "steps_json", "TEXT");
      addColumn("coach_commitments", "easy_json", "TEXT");
      addColumn("coach_profile", "rhythm", "TEXT");
      addColumn("coach_profile", "rhythm_consent_at", "INTEGER");
      addColumn("coach_checkins", "kind", "TEXT NOT NULL DEFAULT 'full'");
      addColumn("coach_reminder_prefs", "practice_lead_minutes", "INTEGER");
      db.exec(`
        CREATE TABLE IF NOT EXISTS coach_measure_entries (
          id TEXT PRIMARY KEY,
          goal_id TEXT NOT NULL REFERENCES coach_goals(id) ON DELETE CASCADE,
          value REAL NOT NULL,
          note TEXT,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_coach_measure_entries_goal
          ON coach_measure_entries(goal_id, created_at DESC);
        CREATE TABLE IF NOT EXISTS coach_intake (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          json TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS coach_practice_notices (
          routine_id TEXT NOT NULL REFERENCES coach_routines(id) ON DELETE CASCADE,
          date_key TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('delivered','missed')),
          at INTEGER NOT NULL,
          PRIMARY KEY (routine_id, date_key)
        );
        PRAGMA user_version = 7;
      `);
      db.exec("COMMIT");
    } catch (cause) {
      try { db.exec("ROLLBACK"); } catch { /* preserve the original failure */ }
      db.close();
      throw cause;
    }
  }

  if (version < 8) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS coach_practice_results (
          id TEXT PRIMARY KEY,
          item_kind TEXT NOT NULL CHECK (item_kind IN ('routine','commitment')),
          item_id TEXT NOT NULL,
          date_key TEXT NOT NULL,
          outcome TEXT NOT NULL CHECK (outcome IN ('done','partial','easy')),
          steps_done INTEGER,
          steps_total INTEGER,
          active_seconds INTEGER,
          feel TEXT CHECK (feel IN ('easy','ok','hard')),
          note TEXT,
          measure_entry_id TEXT,
          offer_state TEXT CHECK (offer_state IN ('accepted','declined')),
          adjustment_json TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE (item_kind, item_id, date_key)
        );
        CREATE INDEX IF NOT EXISTS idx_coach_practice_results_date
          ON coach_practice_results(date_key DESC, updated_at DESC);
        PRAGMA user_version = 8;
      `);
      db.exec("COMMIT");
    } catch (cause) {
      try { db.exec("ROLLBACK"); } catch { /* preserve the original failure */ }
      db.close();
      throw cause;
    }
  }

  if (version < 9) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS coach_outreach (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL CHECK (kind IN ('after-skip','easy-later','silence')),
          key TEXT NOT NULL UNIQUE,
          routine_id TEXT,
          date_key TEXT NOT NULL,
          due_at INTEGER NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('pending','sent','held','dropped')),
          reason TEXT,
          payload TEXT NOT NULL DEFAULT '{}',
          sent_at INTEGER,
          expires_at INTEGER,
          action TEXT,
          acted_at INTEGER,
          outcome_message TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_coach_outreach_date ON coach_outreach(date_key DESC, due_at DESC);
        CREATE TABLE IF NOT EXISTS coach_kv (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        PRAGMA user_version = 9;
      `);
      db.exec("COMMIT");
    } catch (cause) {
      try { db.exec("ROLLBACK"); } catch { /* preserve the original failure */ }
      db.close();
      throw cause;
    }
  }
  if (version < 10) {
    db.exec("BEGIN IMMEDIATE");
    try {
      // 1 = resolved by the model's own tool, not by the person: not an activity signal.
      const columns = db.prepare("PRAGMA table_info(coach_routine_occurrences)").all() as unknown as Array<{ name: string }>;
      if (!columns.some((column) => column.name === "by_tool")) {
        db.exec("ALTER TABLE coach_routine_occurrences ADD COLUMN by_tool INTEGER NOT NULL DEFAULT 0");
      }
      db.exec("PRAGMA user_version = 10");
      db.exec("COMMIT");
    } catch (cause) {
      try { db.exec("ROLLBACK"); } catch { /* preserve the original failure */ }
      db.close();
      throw cause;
    }
  }

  if (version < 11) {
    // The CHECK on `coach_outreach.kind` cannot change in place: a new table, the rows copied, then renamed, in one transaction.
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(`
        CREATE TABLE coach_outreach_v11 (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL CHECK (kind IN ('after-skip','easy-later','silence','morning','evening','weekly')),
          key TEXT NOT NULL UNIQUE,
          routine_id TEXT,
          date_key TEXT NOT NULL,
          due_at INTEGER NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('pending','sent','held','dropped')),
          reason TEXT,
          payload TEXT NOT NULL DEFAULT '{}',
          sent_at INTEGER,
          expires_at INTEGER,
          action TEXT,
          acted_at INTEGER,
          outcome_message TEXT
        );
        INSERT INTO coach_outreach_v11 (id, kind, key, routine_id, date_key, due_at, status, reason, payload, sent_at, expires_at, action, acted_at, outcome_message)
          SELECT id, kind, key, routine_id, date_key, due_at, status, reason, payload, sent_at, expires_at, action, acted_at, outcome_message FROM coach_outreach;
        DROP TABLE coach_outreach;
        ALTER TABLE coach_outreach_v11 RENAME TO coach_outreach;
        CREATE INDEX IF NOT EXISTS idx_coach_outreach_date ON coach_outreach(date_key DESC, due_at DESC);
        CREATE TABLE IF NOT EXISTS coach_moments (
          kind TEXT PRIMARY KEY CHECK (kind IN ('morning','evening','weekly')),
          enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
          minute_of_day INTEGER NOT NULL CHECK (minute_of_day BETWEEN 0 AND 1439),
          weekday INTEGER CHECK (weekday IS NULL OR weekday BETWEEN 0 AND 6)
        );
        PRAGMA user_version = 11;
      `);
      db.exec("COMMIT");
    } catch (cause) {
      try { db.exec("ROLLBACK"); } catch { /* preserve the original failure */ }
      db.close();
      throw cause;
    }
  }

  if (version < 12) {
    // Weekly summaries (weeks.ts): one row per local ISO week, built once.
    db.exec(`
      CREATE TABLE IF NOT EXISTS coach_weeks (
        id TEXT PRIMARY KEY,
        week_key TEXT NOT NULL UNIQUE,
        payload TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        accepted_at INTEGER
      );
      PRAGMA user_version = 12;
    `);
  }

  const transaction = <T>(fn: () => T): T => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (cause) {
      try { db.exec("ROLLBACK"); } catch { /* preserve original error */ }
      throw cause;
    }
  };

  const revision = (): number => Number((db.prepare("SELECT revision FROM coach_meta WHERE id = 1").get() as unknown as { revision: number }).revision);
  const bumpRevision = (): void => { db.prepare("UPDATE coach_meta SET revision = revision + 1 WHERE id = 1").run(); };
  const appendEvent = (eventType: string, entityType: string, entityId: string, payload: JsonObject, at: number): void => {
    db.prepare("INSERT INTO coach_events (event_type, entity_type, entity_id, payload, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(eventType, entityType, entityId, JSON.stringify(validateJsonObject(payload)), at);
  };
  const mutate = <T>(eventType: string, entityType: string, entityId: string, payload: JsonObject, fn: (at: number) => T): T => transaction(() => {
    const at = now();
    const result = fn(at);
    appendEvent(eventType, entityType, entityId, payload, at);
    bumpRevision();
    return result;
  });

  const mustArea = (id: string): AreaRow => {
    const row = db.prepare("SELECT * FROM coach_areas WHERE id = ?").get(id) as unknown as AreaRow | undefined;
    if (!row) throw err("not-found", "area not found");
    return row;
  };
  const mustGoal = (id: string): GoalRow => {
    const row = db.prepare("SELECT * FROM coach_goals WHERE id = ?").get(id) as unknown as GoalRow | undefined;
    if (!row) throw err("not-found", "goal not found");
    return row;
  };
  const mustMilestone = (id: string): MilestoneRow => {
    const row = db.prepare("SELECT * FROM coach_milestones WHERE id = ?").get(id) as unknown as MilestoneRow | undefined;
    if (!row) throw err("not-found", "milestone not found");
    return row;
  };
  const mustCommitment = (id: string): CommitmentRow => {
    const row = db.prepare("SELECT * FROM coach_commitments WHERE id = ?").get(id) as unknown as CommitmentRow | undefined;
    if (!row) throw err("not-found", "commitment not found");
    return row;
  };
  const mustRoutine = (id: string): RoutineRow => {
    const row = db.prepare("SELECT * FROM coach_routines WHERE id = ?").get(id) as unknown as RoutineRow | undefined;
    if (!row) throw err("not-found", "routine not found");
    return row;
  };
  /** The standing default lead for a task that has just got a time: a pending
   * reminder at `dueAt - lead`, only when there is none yet and that moment is ahead. */
  const applyDefaultLead = (id: string): void => {
    const lead = db.prepare("SELECT task_lead_minutes FROM coach_reminder_prefs WHERE id = 1")
      .get() as unknown as { task_lead_minutes: number | null } | undefined;
    if (!lead || lead.task_lead_minutes === null) return;
    const row = mustCommitment(id);
    if (row.status !== "open" || row.due_at === null || reminderPending(row)) return;
    const at = Number(row.due_at) - Number(lead.task_lead_minutes) * 60_000;
    if (at <= now() || at > now() + REMINDER_MAX_AHEAD_MS) return;
    db.prepare("UPDATE coach_commitments SET reminder_at = ?, reminder_delivered_at = NULL, reminder_missed_at = NULL WHERE id = ?")
      .run(new Date(at).toISOString(), id);
  };
  const ensureArea = (id?: string): void => { if (id) mustArea(id); };
  const ensureGoal = (id?: string): void => { if (id) mustGoal(id); };

  const latestMeasure = (goalId: string): { value: number; created_at: number } | undefined =>
    db.prepare("SELECT value, created_at FROM coach_measure_entries WHERE goal_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(goalId) as unknown as { value: number; created_at: number } | undefined;
  const goalFull = (r: GoalRow): CoachGoal => goalOf(r, r.measure_label === null ? undefined : latestMeasure(r.id));
  const optionalMeasure = (value: unknown): CoachGoalMeasure | undefined => {
    if (value === undefined || value === null) return undefined;
    return unwrap(parseMeasure(value));
  };
  const optionalSteps = (value: unknown): CoachStep[] | undefined => {
    if (value === undefined || value === null) return undefined;
    const steps = unwrap(parseSteps(value));
    return steps.length > 0 ? steps : undefined;
  };
  const optionalEasy = (value: unknown): CoachEasyVersion | undefined =>
    value === undefined || value === null ? undefined : unwrap(parseEasy(value));
  const optionalMinutes = (value: unknown): number | undefined =>
    value === undefined || value === null ? undefined : unwrap(parseMinutes(value));
  const jsonOrNull = (value: unknown): string | null => (value === undefined ? null : JSON.stringify(value));

  const store: CoachStore = {
    revision,
    profile() {
      return profileOf(db.prepare("SELECT * FROM coach_profile WHERE id = 1").get() as unknown as ProfileRow);
    },
    updateProfile(patch) {
      const before = store.profile();
      const tone = patch.tone === undefined ? before.tone : enumValue(patch.tone, "tone", ["supportive", "balanced", "direct"] as const);
      const initiative = patch.initiative === undefined ? before.initiative : enumValue(patch.initiative, "initiative", ["reactive", "balanced", "proactive"] as const);
      const timeZone = patch.timeZone === undefined ? before.timeZone : requiredText(patch.timeZone, "timeZone", TIME_ZONE_MAX);
      const onboardingState = patch.onboardingState === undefined ? before.onboardingState : enumValue(patch.onboardingState, "onboardingState", ["new", "started", "complete"] as const);
      const challenge = patch.challengeAssumptions ?? before.challengeAssumptions;
      const rhythm = patch.rhythm === undefined ? before.rhythm : enumValue(patch.rhythm, "rhythm", ["active", "moderate", "off"] as const);
      return mutate("profile.updated", "profile", "profile", {}, (at) => {
        // The completion instant is stamped once, on the transition into
        // "complete". Later tone/initiative/timezone edits leave it alone, so
        // changing a preference can never postpone the first weekly review.
        const completedAt = onboardingState === "complete"
          ? before.onboardingCompletedAt ?? at
          : null;
        // The consent instant is stamped once, the first time the rhythm is chosen.
        const consentAt = before.rhythmConsentAt ?? (rhythm === "active" || rhythm === "moderate" ? at : null);
        db.prepare("UPDATE coach_profile SET tone = ?, initiative = ?, time_zone = ?, challenge_assumptions = ?, onboarding_state = ?, updated_at = ?, onboarding_completed_at = ?, rhythm = ?, rhythm_consent_at = ? WHERE id = 1")
          .run(tone, initiative, timeZone, challenge ? 1 : 0, onboardingState, at, completedAt, rhythm ?? null, consentAt);
        return store.profile();
      });
    },
    getIntake() {
      const row = db.prepare("SELECT json FROM coach_intake WHERE id = 1").get() as unknown as { json: string } | undefined;
      if (!row) return null;
      try {
        const parsed = JSON.parse(row.json) as unknown;
        return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed as CoachIntake : null;
      } catch {
        return null;
      }
    },
    setIntake(intake) {
      // Bookkeeping like the calendars: no revision, no event.
      db.prepare("INSERT INTO coach_intake (id, json, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at")
        .run(JSON.stringify(intake), now());
      return intake;
    },

    canonicalSessionId() {
      const row = db.prepare("SELECT canonical_session_id FROM coach_meta WHERE id = 1")
        .get() as unknown as { canonical_session_id: string | null };
      return row.canonical_session_id ?? undefined;
    },
    setCanonicalSessionId(sessionId) {
      const value = sessionId === null ? null : requiredText(sessionId, "sessionId", 200);
      // Pure pointer bookkeeping: no revision bump and no audit event, so
      // opening a chat never looks like a change to the user's plan.
      db.prepare("UPDATE coach_meta SET canonical_session_id = ? WHERE id = 1").run(value);
    },

    listAreas() {
      return (db.prepare("SELECT * FROM coach_areas ORDER BY sort_order ASC, created_at ASC").all() as unknown as AreaRow[]).map(areaOf);
    },
    getArea(id) {
      const row = db.prepare("SELECT * FROM coach_areas WHERE id = ?").get(id) as unknown as AreaRow | undefined;
      return row ? areaOf(row) : undefined;
    },
    createArea(input) {
      const id = randomUUID();
      const title = requiredText(input.title, "title");
      const sortOrder = input.sortOrder === undefined ? store.listAreas().length : intRange(input.sortOrder, "sortOrder", 0, 100_000);
      return mutate("area.created", "area", id, { title }, (at) => {
        db.prepare("INSERT INTO coach_areas (id, title, status, sort_order, created_at, updated_at) VALUES (?, ?, 'active', ?, ?, ?)")
          .run(id, title, sortOrder, at, at);
        return areaOf(mustArea(id));
      });
    },
    updateArea(id, patch) {
      const current = areaOf(mustArea(id));
      const title = patch.title === undefined ? current.title : requiredText(patch.title, "title");
      const status = patch.status === undefined ? current.status : enumValue(patch.status, "status", ["active", "archived"] as const);
      const sortOrder = patch.sortOrder === undefined ? current.sortOrder : intRange(patch.sortOrder, "sortOrder", 0, 100_000);
      return mutate("area.updated", "area", id, {}, (at) => {
        db.prepare("UPDATE coach_areas SET title = ?, status = ?, sort_order = ?, updated_at = ? WHERE id = ?")
          .run(title, status, sortOrder, at, id);
        return areaOf(mustArea(id));
      });
    },

    listGoals(status) {
      const rows = (status
        ? db.prepare("SELECT * FROM coach_goals WHERE status = ? ORDER BY priority DESC, updated_at DESC").all(status)
        : db.prepare("SELECT * FROM coach_goals ORDER BY priority DESC, updated_at DESC").all()) as unknown as GoalRow[];
      return rows.map(goalFull);
    },
    getGoal(id) {
      const row = db.prepare("SELECT * FROM coach_goals WHERE id = ?").get(id) as unknown as GoalRow | undefined;
      return row ? goalFull(row) : undefined;
    },
    createGoal(input) {
      ensureArea(input.areaId);
      const id = randomUUID();
      const title = requiredText(input.title, "title");
      const desiredOutcome = optionalText(input.desiredOutcome, "desiredOutcome");
      const why = optionalText(input.why, "why");
      const priority = intRange(input.priority ?? 2, "priority", 1, 3) as 1 | 2 | 3;
      const targetAt = optionalTime(input.targetAt, "targetAt");
      const measure = optionalMeasure(input.measure);
      return mutate("goal.created", "goal", id, { title }, (at) => {
        db.prepare("INSERT INTO coach_goals (id, area_id, title, desired_outcome, why, status, priority, target_at, measure_label, measure_unit, measure_baseline, measure_target, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?)")
          .run(id, input.areaId ?? null, title, desiredOutcome ?? null, why ?? null, priority, targetAt ?? null, measure?.label ?? null, measure?.unit ?? null, measure?.baseline ?? null, measure?.target ?? null, at, at);
        return goalFull(mustGoal(id));
      });
    },
    updateGoal(id, patch) {
      const current = goalFull(mustGoal(id));
      const areaId = patch.areaId === undefined ? current.areaId : patch.areaId ?? undefined;
      ensureArea(areaId);
      const title = patch.title === undefined ? current.title : requiredText(patch.title, "title");
      const desiredOutcome = patch.desiredOutcome === undefined ? current.desiredOutcome : optionalText(patch.desiredOutcome, "desiredOutcome");
      const why = patch.why === undefined ? current.why : optionalText(patch.why, "why");
      const status = patch.status === undefined ? current.status : enumValue(patch.status, "status", ["active", "paused", "completed", "cancelled"] as const);
      const priority = patch.priority === undefined ? current.priority : intRange(patch.priority, "priority", 1, 3) as 1 | 2 | 3;
      const targetAt = patch.targetAt === undefined ? current.targetAt : optionalTime(patch.targetAt, "targetAt");
      const measure = patch.measure === undefined
        ? current.measure && { label: current.measure.label, ...(current.measure.unit ? { unit: current.measure.unit } : {}), baseline: current.measure.baseline, target: current.measure.target }
        : optionalMeasure(patch.measure);
      return mutate("goal.updated", "goal", id, {}, (at) => {
        db.prepare("UPDATE coach_goals SET area_id = ?, title = ?, desired_outcome = ?, why = ?, status = ?, priority = ?, target_at = ?, measure_label = ?, measure_unit = ?, measure_baseline = ?, measure_target = ?, updated_at = ? WHERE id = ?")
          .run(areaId ?? null, title, desiredOutcome ?? null, why ?? null, status, priority, targetAt ?? null, measure?.label ?? null, measure?.unit ?? null, measure?.baseline ?? null, measure?.target ?? null, at, id);
        return goalFull(mustGoal(id));
      });
    },
    logMeasure(goalId, input) {
      const row = mustGoal(goalId);
      if (row.measure_label === null) throw err("no-measure", "this goal has no measure");
      const value = input.value;
      if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > 1e9) throw err("invalid-input", "value must be a finite number");
      const note = optionalText(input.note, "note", 200);
      const id = randomUUID();
      return mutate("goal.measure-logged", "goal", goalId, { value }, (at) => {
        db.prepare("INSERT INTO coach_measure_entries (id, goal_id, value, note, created_at) VALUES (?, ?, ?, ?, ?)").run(id, goalId, value, note ?? null, at);
        return {
          goal: goalFull(mustGoal(goalId)),
          entry: measureEntryOf(db.prepare("SELECT * FROM coach_measure_entries WHERE id = ?").get(id) as unknown as MeasureEntryRow),
        };
      });
    },
    updateMeasureEntry(entryId, value) {
      const row = db.prepare("SELECT * FROM coach_measure_entries WHERE id = ?").get(entryId) as unknown as MeasureEntryRow | undefined;
      if (!row) throw err("not-found", "measure entry not found");
      if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > 1e9) throw err("invalid-input", "value must be a finite number");
      return mutate("goal.measure-updated", "goal", row.goal_id, { value }, () => {
        db.prepare("UPDATE coach_measure_entries SET value = ? WHERE id = ?").run(value, entryId);
        return measureEntryOf(db.prepare("SELECT * FROM coach_measure_entries WHERE id = ?").get(entryId) as unknown as MeasureEntryRow);
      });
    },
    deleteMeasureEntry(entryId) {
      const row = db.prepare("SELECT * FROM coach_measure_entries WHERE id = ?").get(entryId) as unknown as MeasureEntryRow | undefined;
      if (!row) return;
      mutate("goal.measure-removed", "goal", row.goal_id, {}, () => {
        db.prepare("DELETE FROM coach_measure_entries WHERE id = ?").run(entryId);
      });
    },
    getMeasureEntry(entryId) {
      const row = db.prepare("SELECT * FROM coach_measure_entries WHERE id = ?").get(entryId) as unknown as MeasureEntryRow | undefined;
      return row ? measureEntryOf(row) : undefined;
    },

    getPracticeResult(id) {
      const row = db.prepare("SELECT * FROM coach_practice_results WHERE id = ?").get(id) as unknown as PracticeResultRow | undefined;
      return row ? practiceResultOf(row) : undefined;
    },
    findPracticeResult(kind, itemId, date) {
      const row = db.prepare("SELECT * FROM coach_practice_results WHERE item_kind = ? AND item_id = ? AND date_key = ?")
        .get(kind, itemId, dateKeyOf(date, "date")) as unknown as PracticeResultRow | undefined;
      return row ? practiceResultOf(row) : undefined;
    },
    listPracticeResults(input = {}) {
      const where: string[] = [];
      const args: Array<string | number> = [];
      if (input.kind) { where.push("item_kind = ?"); args.push(enumValue(input.kind, "kind", ["routine", "commitment"] as const)); }
      if (input.itemId) { where.push("item_id = ?"); args.push(input.itemId); }
      if (input.fromDate) { where.push("date_key >= ?"); args.push(dateKeyOf(input.fromDate, "fromDate")); }
      if (input.toDate) { where.push("date_key <= ?"); args.push(dateKeyOf(input.toDate, "toDate")); }
      args.push(intRange(input.limit ?? 100, "limit", 1, LIMIT_MAX));
      const sql = `SELECT * FROM coach_practice_results${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY date_key DESC, updated_at DESC, rowid DESC LIMIT ?`;
      return (db.prepare(sql).all(...args) as unknown as PracticeResultRow[]).map(practiceResultOf);
    },
    savePracticeResult(input) {
      const kind = enumValue(input.kind, "kind", ["routine", "commitment"] as const);
      const date = dateKeyOf(input.date, "date");
      const outcome = enumValue(input.outcome, "outcome", ["done", "partial", "easy"] as const);
      const done = input.stepsDone === undefined ? null : intRange(input.stepsDone, "stepsDone", 0, 100);
      const total = input.stepsTotal === undefined ? null : intRange(input.stepsTotal, "stepsTotal", 0, 100);
      if (done !== null && total !== null && done > total) throw err("invalid-input", "stepsDone exceeds stepsTotal");
      const seconds = input.activeSeconds === undefined ? null : intRange(input.activeSeconds, "activeSeconds", 0, 86_400);
      const itemId = requiredText(input.itemId, "itemId", 200);
      const id = randomUUID();
      return mutate("result.recorded", "result", id, { kind, date, outcome }, (at) => {
        db.prepare(`INSERT INTO coach_practice_results (id, item_kind, item_id, date_key, outcome, steps_done, steps_total, active_seconds, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(item_kind, item_id, date_key) DO UPDATE SET outcome = excluded.outcome, steps_done = excluded.steps_done,
            steps_total = excluded.steps_total, active_seconds = excluded.active_seconds, updated_at = excluded.updated_at`)
          .run(id, kind, itemId, date, outcome, done, total, seconds, at, at);
        return practiceResultOf(db.prepare("SELECT * FROM coach_practice_results WHERE item_kind = ? AND item_id = ? AND date_key = ?")
          .get(kind, itemId, date) as unknown as PracticeResultRow);
      });
    },
    updatePracticeResult(id, patch) {
      const row = db.prepare("SELECT * FROM coach_practice_results WHERE id = ?").get(id) as unknown as PracticeResultRow | undefined;
      if (!row) throw err("not-found", "result not found");
      const set: string[] = [];
      const args: Array<string | number | null> = [];
      if (patch.feel !== undefined) { set.push("feel = ?"); args.push(patch.feel === null ? null : enumValue(patch.feel, "feel", ["easy", "ok", "hard"] as const)); }
      if (patch.note !== undefined) { set.push("note = ?"); args.push(patch.note === null ? null : optionalText(patch.note, "note", 280) ?? null); }
      if (patch.measureEntryId !== undefined) { set.push("measure_entry_id = ?"); args.push(patch.measureEntryId); }
      if (patch.offerState !== undefined) { set.push("offer_state = ?"); args.push(patch.offerState === null ? null : enumValue(patch.offerState, "offerState", ["accepted", "declined"] as const)); }
      if (patch.adjustment !== undefined) { set.push("adjustment_json = ?"); args.push(patch.adjustment === null ? null : JSON.stringify(patch.adjustment)); }
      if (set.length === 0) return practiceResultOf(row);
      return mutate("result.updated", "result", id, {}, (at) => {
        db.prepare(`UPDATE coach_practice_results SET ${set.join(", ")}, updated_at = ? WHERE id = ?`).run(...args, at, id);
        return practiceResultOf(db.prepare("SELECT * FROM coach_practice_results WHERE id = ?").get(id) as unknown as PracticeResultRow);
      });
    },
    deletePracticeResult(id) {
      if (!db.prepare("SELECT 1 AS ok FROM coach_practice_results WHERE id = ?").get(id)) return;
      mutate("result.removed", "result", id, {}, () => {
        db.prepare("DELETE FROM coach_practice_results WHERE id = ?").run(id);
      });
    },

    listMeasureEntries(goalId, limit = 60) {
      mustGoal(goalId);
      const bounded = intRange(limit, "limit", 1, LIMIT_MAX);
      return (db.prepare("SELECT * FROM coach_measure_entries WHERE goal_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?")
        .all(goalId, bounded) as unknown as MeasureEntryRow[]).map(measureEntryOf);
    },
    setPrimaryGoal(id) {
      if (id === null) {
        return mutate("goal.primary-cleared", "goal", "primary", {}, (at) => {
          db.prepare("UPDATE coach_goals SET priority = 2, updated_at = ? WHERE priority = 3").run(at);
          return undefined;
        });
      }
      const current = goalFull(mustGoal(id));
      if (current.status !== "active") throw err("conflict", "only an active goal can be the primary goal");
      return mutate("goal.primary-set", "goal", id, { title: current.title }, (at) => {
        // Exactly one goal holds the top band. Demote first so a crash cannot
        // leave two primaries behind — both statements share one transaction.
        db.prepare("UPDATE coach_goals SET priority = 2, updated_at = ? WHERE priority = 3 AND id <> ?").run(at, id);
        db.prepare("UPDATE coach_goals SET priority = 3, updated_at = ? WHERE id = ?").run(at, id);
        return goalFull(mustGoal(id));
      });
    },

    listMilestones(goalId) {
      mustGoal(goalId);
      return (db.prepare("SELECT * FROM coach_milestones WHERE goal_id = ? ORDER BY sort_order ASC, created_at ASC").all(goalId) as unknown as MilestoneRow[]).map(milestoneOf);
    },
    createMilestone(input) {
      mustGoal(input.goalId);
      const id = randomUUID();
      const title = requiredText(input.title, "title");
      const dueAt = optionalTime(input.dueAt, "dueAt");
      const sortOrder = input.sortOrder === undefined ? store.listMilestones(input.goalId).length : intRange(input.sortOrder, "sortOrder", 0, 100_000);
      return mutate("milestone.created", "milestone", id, { goalId: input.goalId, title }, (at) => {
        db.prepare("INSERT INTO coach_milestones (id, goal_id, title, status, due_at, sort_order, created_at, updated_at) VALUES (?, ?, ?, 'open', ?, ?, ?, ?)")
          .run(id, input.goalId, title, dueAt ?? null, sortOrder, at, at);
        return milestoneOf(mustMilestone(id));
      });
    },
    updateMilestone(id, patch) {
      const current = milestoneOf(mustMilestone(id));
      const title = patch.title === undefined ? current.title : requiredText(patch.title, "title");
      const status = patch.status === undefined ? current.status : enumValue(patch.status, "status", ["open", "done", "cancelled"] as const);
      const dueAt = patch.dueAt === undefined ? current.dueAt : optionalTime(patch.dueAt, "dueAt");
      const sortOrder = patch.sortOrder === undefined ? current.sortOrder : intRange(patch.sortOrder, "sortOrder", 0, 100_000);
      return mutate("milestone.updated", "milestone", id, {}, (at) => {
        db.prepare("UPDATE coach_milestones SET title = ?, status = ?, due_at = ?, sort_order = ?, updated_at = ? WHERE id = ?")
          .run(title, status, dueAt ?? null, sortOrder, at, id);
        return milestoneOf(mustMilestone(id));
      });
    },

    listCommitments(query = {}) {
      const where: string[] = [];
      const args: Array<string | number> = [];
      if (query.status) { where.push("status = ?"); args.push(query.status); }
      if (query.goalId) { where.push("goal_id = ?"); args.push(query.goalId); }
      if (query.from !== undefined) { where.push("planned_for >= ?"); args.push(optionalTime(query.from, "from")!); }
      if (query.to !== undefined) { where.push("planned_for < ?"); args.push(optionalTime(query.to, "to")!); }
      const limit = intRange(query.limit ?? 200, "limit", 1, LIMIT_MAX);
      args.push(limit);
      const sql = `SELECT * FROM coach_commitments${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY CASE WHEN planned_for IS NULL THEN 1 ELSE 0 END, planned_for ASC, created_at ASC LIMIT ?`;
      return (db.prepare(sql).all(...args) as unknown as CommitmentRow[]).map(commitmentOf);
    },
    listBucket(bucket, day, limit) {
      const bounded = intRange(limit, "limit", 1, LIMIT_MAX);
      const { where, args } = bucketPredicate(bucket, day);
      // Primary goal first, then soonest, then oldest — the same order the
      // UI presents, so "the first three" never needs a client-side sort over
      // the whole open set.
      const sql = `SELECT c.* FROM coach_commitments c
        LEFT JOIN coach_goals g ON g.id = c.goal_id
        WHERE ${where}
        ORDER BY COALESCE(g.priority, 0) DESC,
                 COALESCE(c.due_at, c.planned_for) IS NULL,
                 COALESCE(c.due_at, c.planned_for) ASC,
                 c.created_at ASC
        LIMIT ?`;
      return (db.prepare(sql).all(...args, bounded) as unknown as CommitmentRow[]).map(commitmentOf);
    },
    countBucket(bucket, day) {
      const { where, args } = bucketPredicate(bucket, day);
      const row = db.prepare(`SELECT COUNT(*) AS n FROM coach_commitments c WHERE ${where}`)
        .get(...args) as unknown as { n: number };
      return Number(row.n);
    },
    getCommitment(id) {
      const row = db.prepare("SELECT * FROM coach_commitments WHERE id = ?").get(id) as unknown as CommitmentRow | undefined;
      return row ? commitmentOf(row) : undefined;
    },
    createCommitment(input) {
      ensureGoal(input.goalId);
      const id = randomUUID();
      const title = requiredText(input.title, "title");
      const plannedFor = optionalTime(input.plannedFor, "plannedFor");
      const dueAt = optionalTime(input.dueAt, "dueAt");
      const estimateMinutes = input.estimateMinutes === undefined ? undefined : intRange(input.estimateMinutes, "estimateMinutes", 1, 24 * 60);
      const source = enumValue(input.source ?? "user", "source", ["user", "agent", "import"] as const);
      const sourceSessionId = optionalText(input.sourceSessionId, "sourceSessionId", 200);
      const steps = optionalSteps(input.steps);
      const easy = optionalEasy(input.easy);
      return mutate("commitment.created", "commitment", id, { title }, (at) => {
        db.prepare("INSERT INTO coach_commitments (id, goal_id, title, status, planned_for, due_at, estimate_minutes, source, source_session_id, completed_at, last_reason, steps_json, easy_json, created_at, updated_at) VALUES (?, ?, ?, 'open', ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?)")
          .run(id, input.goalId ?? null, title, plannedFor ?? null, dueAt ?? null, estimateMinutes ?? null, source, sourceSessionId ?? null, jsonOrNull(steps), jsonOrNull(easy), at, at);
        if (dueAt !== undefined) applyDefaultLead(id);
        return commitmentOf(mustCommitment(id));
      });
    },
    completeCommitment(id, variant) {
      const current = commitmentOf(mustCommitment(id));
      if (current.status === "done") return current;
      if (current.status === "cancelled") throw err("conflict", "cancelled commitment cannot be completed");
      const clear = reminderPending(mustCommitment(id)) ? `, ${CLEAR_REMINDER_SQL}` : "";
      return mutate("commitment.completed", "commitment", id, {}, (at) => {
        if (variant === "easy") {
          db.prepare(`UPDATE coach_commitments SET status = 'done', completed_at = ?, updated_at = ?, last_reason = 'easy'${clear} WHERE id = ?`).run(at, at, id);
        } else {
          db.prepare(`UPDATE coach_commitments SET status = 'done', completed_at = ?, updated_at = ?${clear} WHERE id = ?`).run(at, at, id);
        }
        return commitmentOf(mustCommitment(id));
      });
    },
    rescheduleCommitment(id, plannedFor, reason, dueAt) {
      const row = mustCommitment(id);
      const current = commitmentOf(row);
      if (current.status === "done" || current.status === "cancelled") throw err("conflict", `${current.status} commitment cannot be rescheduled`);
      const target = optionalTime(plannedFor, "plannedFor")!;
      const why = optionalText(reason, "reason", REASON_MAX);
      const newDue = dueAt === undefined ? undefined : dueAt === null ? null : optionalTime(dueAt, "dueAt")!;
      // A pending reminder keeps its distance from the start; with no start to
      // measure from, or landing in the past, it is cleared (and the answer says so).
      // Without `dueAt` the start is the planned day, exactly as before; with
      // it, the start is the effective time (`dueAt ?? plannedFor`).
      let nextReminderAt: string | null | undefined; // undefined: leave as is
      if (reminderPending(row)) {
        const from = newDue === undefined ? current.plannedFor : current.dueAt ?? current.plannedFor;
        const to = newDue === undefined ? target : newDue ?? target;
        const moved = from === undefined ? Number.NaN : Date.parse(row.reminder_at!) + (to - from);
        nextReminderAt = Number.isFinite(moved) && moved > now() ? new Date(moved).toISOString() : null;
      }
      const result = mutate("commitment.rescheduled", "commitment", id, {
        plannedFor: target,
        ...(newDue !== undefined ? { dueAt: newDue } : {}),
        ...(why ? { reason: why } : {}),
      }, (at) => {
        db.prepare("UPDATE coach_commitments SET status = 'open', planned_for = ?, last_reason = ?, updated_at = ? WHERE id = ?").run(target, why ?? null, at, id);
        if (newDue !== undefined) db.prepare("UPDATE coach_commitments SET due_at = ? WHERE id = ?").run(newDue, id);
        if (nextReminderAt === null) db.prepare(`UPDATE coach_commitments SET ${CLEAR_REMINDER_SQL} WHERE id = ?`).run(id);
        else if (nextReminderAt !== undefined) db.prepare("UPDATE coach_commitments SET reminder_at = ? WHERE id = ?").run(nextReminderAt, id);
        if (current.dueAt === undefined && typeof newDue === "number" && !reminderPending(row)) applyDefaultLead(id);
        return commitmentOf(mustCommitment(id));
      });
      return nextReminderAt === null ? { ...result, reminderCleared: true } : result;
    },
    reopenCommitment(id, reminderAt) {
      const current = commitmentOf(mustCommitment(id));
      if (current.status !== "done" && current.status !== "skipped") throw err("conflict", `${current.status} commitment cannot be reopened`);
      // A past or malformed instant is ignored: the undo must not fail over it.
      let instant: string | undefined;
      if (typeof reminderAt === "string" && ISO_INSTANT.test(reminderAt)) {
        const ms = Date.parse(reminderAt);
        if (Number.isFinite(ms) && ms > now() && ms <= now() + REMINDER_MAX_AHEAD_MS) instant = new Date(ms).toISOString();
      }
      return mutate("commitment.reopened", "commitment", id, instant ? { at: instant } : {}, (at) => {
        db.prepare("UPDATE coach_commitments SET status = 'open', completed_at = NULL, last_reason = NULL, updated_at = ? WHERE id = ?").run(at, id);
        if (instant) db.prepare("UPDATE coach_commitments SET reminder_at = ?, reminder_delivered_at = NULL, reminder_missed_at = NULL WHERE id = ?").run(instant, id);
        return commitmentOf(mustCommitment(id));
      });
    },
    updateCommitment(id, patch) {
      const row = mustCommitment(id);
      const current = commitmentOf(row);
      if (current.status !== "open") throw err("conflict", `${current.status} commitment cannot be edited`);
      const set: string[] = [];
      const args: Array<string | number | null> = [];
      const changed: JsonObject = {};
      if (patch.title !== undefined) { const v = requiredText(patch.title, "title"); set.push("title = ?"); args.push(v); changed.title = v; }
      if (patch.estimateMinutes !== undefined) {
        const v = patch.estimateMinutes === null ? null : intRange(patch.estimateMinutes, "estimateMinutes", 1, 24 * 60);
        set.push("estimate_minutes = ?"); args.push(v); changed.estimateMinutes = v;
      }
      let dueAt = current.dueAt;
      if (patch.dueAt !== undefined) {
        const v = patch.dueAt === null ? null : optionalTime(patch.dueAt, "dueAt")!;
        set.push("due_at = ?"); args.push(v); changed.dueAt = v; dueAt = v ?? undefined;
      }
      let plannedFor = current.plannedFor;
      if (patch.plannedFor !== undefined) {
        const v = optionalTime(patch.plannedFor, "plannedFor")!;
        set.push("planned_for = ?"); args.push(v); changed.plannedFor = v; plannedFor = v;
      }
      if (patch.goalId !== undefined) {
        if (patch.goalId !== null) ensureGoal(patch.goalId);
        set.push("goal_id = ?"); args.push(patch.goalId); changed.goalId = patch.goalId;
      }
      if (set.length === 0) return current;
      const from = current.dueAt ?? current.plannedFor;
      const to = dueAt ?? plannedFor;
      let nextReminderAt: string | null | undefined; // undefined: leave as is
      if (reminderPending(row) && from !== to) {
        const moved = from === undefined || to === undefined ? Number.NaN : Date.parse(row.reminder_at!) + (to - from);
        nextReminderAt = Number.isFinite(moved) && moved > now() ? new Date(moved).toISOString() : null;
      }
      const result = mutate("commitment.updated", "commitment", id, changed, (at) => {
        db.prepare(`UPDATE coach_commitments SET ${set.join(", ")}, updated_at = ? WHERE id = ?`).run(...args, at, id);
        if (nextReminderAt === null) db.prepare(`UPDATE coach_commitments SET ${CLEAR_REMINDER_SQL} WHERE id = ?`).run(id);
        else if (nextReminderAt !== undefined) db.prepare("UPDATE coach_commitments SET reminder_at = ? WHERE id = ?").run(nextReminderAt, id);
        if (current.dueAt === undefined && dueAt !== undefined && !reminderPending(row)) applyDefaultLead(id);
        return commitmentOf(mustCommitment(id));
      });
      return nextReminderAt === null ? { ...result, reminderCleared: true } : result;
    },
    listDoneBetween(window, limit) {
      const start = optionalTime(window.start, "window.start")!;
      const end = optionalTime(window.end, "window.end")!;
      const bounded = intRange(limit, "limit", 1, LIMIT_MAX);
      return (db.prepare("SELECT * FROM coach_commitments WHERE status = 'done' AND completed_at >= ? AND completed_at < ? ORDER BY completed_at DESC LIMIT ?")
        .all(start, end, bounded) as unknown as CommitmentRow[]).map(commitmentOf);
    },
    countDoneBetween(window) {
      const start = optionalTime(window.start, "window.start")!;
      const end = optionalTime(window.end, "window.end")!;
      const row = db.prepare("SELECT COUNT(*) AS n FROM coach_commitments WHERE status = 'done' AND completed_at >= ? AND completed_at < ?")
        .get(start, end) as unknown as { n: number };
      return Number(row.n);
    },
    daySessionId(dayKey) {
      const row = db.prepare("SELECT session_id FROM coach_day_sessions WHERE day_key = ?")
        .get(dateKeyOf(dayKey, "dayKey")) as unknown as { session_id: string } | undefined;
      return row?.session_id;
    },
    listDaySessions(limit) {
      const bounded = intRange(limit, "limit", 1, LIMIT_MAX);
      return (db.prepare("SELECT day_key, session_id FROM coach_day_sessions ORDER BY day_key DESC LIMIT ?")
        .all(bounded) as unknown as Array<{ day_key: string; session_id: string }>)
        .map((row) => ({ dayKey: row.day_key, sessionId: row.session_id }));
    },
    setDaySessionId(dayKey, sessionId) {
      // Pure pointer bookkeeping, like the canonical session id: no revision, no event.
      db.prepare("INSERT INTO coach_day_sessions (day_key, session_id, created_at) VALUES (?, ?, ?) ON CONFLICT(day_key) DO UPDATE SET session_id = excluded.session_id")
        .run(dateKeyOf(dayKey, "dayKey"), requiredText(sessionId, "sessionId", 200), now());
    },
    setReminder(id, at) {
      if (at !== null && typeof at !== "string") throw err("invalid-input", "at must be an ISO-8601 instant or null");
      const row = mustCommitment(id);
      if (row.status === "done" || row.status === "cancelled") throw err("conflict", `${row.status} commitment cannot have a reminder`);
      let instant: string | null = null;
      if (at !== null) {
        const ms = ISO_INSTANT.test(at) ? Date.parse(at) : Number.NaN;
        if (!Number.isFinite(ms)) throw err("invalid-input", "at must be an ISO-8601 instant");
        const current = now();
        if (ms < current - REMINDER_SLACK_MS) throw err("invalid-input", "at must be in the future");
        if (ms > current + REMINDER_MAX_AHEAD_MS) throw err("invalid-input", "at must be at most 366 days ahead");
        instant = new Date(ms).toISOString();
      }
      return mutate(instant ? "commitment.reminder-set" : "commitment.reminder-cleared", "commitment", id, instant ? { at: instant } : {}, () => {
        db.prepare("UPDATE coach_commitments SET reminder_at = ?, reminder_delivered_at = NULL, reminder_missed_at = NULL WHERE id = ?").run(instant, id);
        return commitmentOf(mustCommitment(id));
      });
    },
    nextReminder() {
      const rows = db.prepare(`SELECT * FROM coach_commitments WHERE status = 'open' AND reminder_at IS NOT NULL
        AND reminder_delivered_at IS NULL AND reminder_missed_at IS NULL`).all() as unknown as CommitmentRow[];
      let best: CoachDueReminder | undefined;
      for (const row of rows) {
        const atMs = Date.parse(row.reminder_at!);
        if (Number.isFinite(atMs) && (!best || atMs < best.atMs)) best = { commitment: commitmentOf(row), atMs };
      }
      return best;
    },
    markReminder(id, at, outcome) {
      const row = db.prepare("SELECT * FROM coach_commitments WHERE id = ?").get(id) as unknown as CommitmentRow | undefined;
      if (!row || !reminderPending(row) || row.reminder_at !== at) return false;
      const stamp = new Date(now()).toISOString();
      mutate(`commitment.reminder-${outcome}`, "commitment", id, { at }, () => {
        db.prepare(`UPDATE coach_commitments SET ${outcome === "delivered" ? "reminder_delivered_at" : "reminder_missed_at"} = ? WHERE id = ?`).run(stamp, id);
      });
      return true;
    },
    skipCommitment(id, reason) {
      const current = commitmentOf(mustCommitment(id));
      if (current.status === "skipped") return current;
      if (current.status === "done" || current.status === "cancelled") throw err("conflict", `${current.status} commitment cannot be skipped`);
      const why = optionalText(reason, "reason", REASON_MAX);
      return mutate("commitment.skipped", "commitment", id, why ? { reason: why } : {}, (at) => {
        db.prepare("UPDATE coach_commitments SET status = 'skipped', last_reason = ?, updated_at = ? WHERE id = ?").run(why ?? null, at, id);
        return commitmentOf(mustCommitment(id));
      });
    },
    cancelCommitment(id, reason) {
      const current = commitmentOf(mustCommitment(id));
      if (current.status === "cancelled") return current;
      if (current.status === "done") throw err("conflict", "completed commitment cannot be cancelled");
      const why = optionalText(reason, "reason", REASON_MAX);
      return mutate("commitment.cancelled", "commitment", id, why ? { reason: why } : {}, (at) => {
        const clear = reminderPending(mustCommitment(id)) ? `, ${CLEAR_REMINDER_SQL}` : "";
        db.prepare(`UPDATE coach_commitments SET status = 'cancelled', last_reason = ?, updated_at = ?${clear} WHERE id = ?`).run(why ?? null, at, id);
        return commitmentOf(mustCommitment(id));
      });
    },

    listRoutines(status) {
      const rows = (status
        ? db.prepare("SELECT * FROM coach_routines WHERE status = ? ORDER BY updated_at DESC").all(status)
        : db.prepare("SELECT * FROM coach_routines ORDER BY updated_at DESC").all()) as unknown as RoutineRow[];
      return rows.map(routineOf);
    },
    getRoutine(id) {
      const row = db.prepare("SELECT * FROM coach_routines WHERE id = ?").get(id) as unknown as RoutineRow | undefined;
      return row ? routineOf(row) : undefined;
    },
    createRoutine(input) {
      ensureGoal(input.goalId);
      const id = randomUUID();
      const title = requiredText(input.title, "title");
      const cadence = validateCadence(input.cadence);
      const preferred = input.preferredMinuteOfDay === undefined ? undefined : intRange(input.preferredMinuteOfDay, "preferredMinuteOfDay", 0, 1439);
      const minutes = optionalMinutes(input.minutes);
      const steps = optionalSteps(input.steps);
      const easy = optionalEasy(input.easy);
      return mutate("routine.created", "routine", id, { title }, (at) => {
        db.prepare("INSERT INTO coach_routines (id, goal_id, title, cadence, preferred_minute_of_day, minutes, steps_json, easy_json, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)")
          .run(id, input.goalId ?? null, title, JSON.stringify(cadence), preferred ?? null, minutes ?? null, jsonOrNull(steps), jsonOrNull(easy), at, at);
        return routineOf(mustRoutine(id));
      });
    },
    updateRoutine(id, patch) {
      const current = routineOf(mustRoutine(id));
      const goalId = patch.goalId === undefined ? current.goalId : patch.goalId ?? undefined;
      ensureGoal(goalId);
      const title = patch.title === undefined ? current.title : requiredText(patch.title, "title");
      const cadence = patch.cadence === undefined ? current.cadence : validateCadence(patch.cadence);
      const preferred = patch.preferredMinuteOfDay === undefined ? current.preferredMinuteOfDay : patch.preferredMinuteOfDay === null ? undefined : intRange(patch.preferredMinuteOfDay, "preferredMinuteOfDay", 0, 1439);
      const status = patch.status === undefined ? current.status : enumValue(patch.status, "status", ["active", "paused", "archived"] as const);
      const minutes = patch.minutes === undefined ? current.minutes : optionalMinutes(patch.minutes);
      const steps = patch.steps === undefined ? current.steps : optionalSteps(patch.steps);
      const easy = patch.easy === undefined ? current.easy : optionalEasy(patch.easy);
      return mutate("routine.updated", "routine", id, {}, (at) => {
        db.prepare("UPDATE coach_routines SET goal_id = ?, title = ?, cadence = ?, preferred_minute_of_day = ?, minutes = ?, steps_json = ?, easy_json = ?, status = ?, updated_at = ? WHERE id = ?")
          .run(goalId ?? null, title, JSON.stringify(cadence), preferred ?? null, minutes ?? null, jsonOrNull(steps), jsonOrNull(easy), status, at, id);
        return routineOf(mustRoutine(id));
      });
    },

    getRoutineOccurrence(routineId, dateKey) {
      const row = db.prepare("SELECT * FROM coach_routine_occurrences WHERE routine_id = ? AND date_key = ?")
        .get(routineId, dateKeyOf(dateKey, "dateKey")) as unknown as OccurrenceRow | undefined;
      return row ? occurrenceOf(row) : undefined;
    },
    listOccurrencesForDay(dateKey) {
      return (db.prepare("SELECT * FROM coach_routine_occurrences WHERE date_key = ? ORDER BY created_at DESC LIMIT ?")
        .all(dateKeyOf(dateKey, "dateKey"), LIMIT_MAX) as unknown as OccurrenceRow[]).map(occurrenceOf);
    },
    listRoutineOccurrences(input) {
      const limit = intRange(input.limit ?? 60, "limit", 1, LIMIT_MAX);
      const where: string[] = [];
      const args: Array<string | number> = [];
      if (input.routineId) { where.push("routine_id = ?"); args.push(requiredText(input.routineId, "routineId", 200)); }
      if (input.dateKeys) {
        const keys = input.dateKeys.map((key) => dateKeyOf(key, "dateKey"));
        if (keys.length === 0) return [];
        where.push(`date_key IN (${keys.map(() => "?").join(", ")})`);
        args.push(...keys);
      }
      args.push(limit);
      const sql = `SELECT * FROM coach_routine_occurrences${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY date_key DESC, created_at DESC LIMIT ?`;
      return (db.prepare(sql).all(...args) as unknown as OccurrenceRow[]).map(occurrenceOf);
    },
    setRoutineOccurrence(input) {
      mustRoutine(input.routineId);
      const dateKey = dateKeyOf(input.dateKey, "dateKey");
      const status = enumValue(input.status, "status", ["done", "skipped"] as const);
      const reason = optionalText(input.reason, "reason", REASON_MAX);
      return mutate(`routine.${status}`, "routine", input.routineId, {
        dateKey,
        ...(reason ? { reason } : {}),
      }, (at) => {
        // One row per routine-day: re-resolving replaces, never appends.
        db.prepare(`INSERT INTO coach_routine_occurrences (routine_id, date_key, status, reason, created_at, by_tool)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(routine_id, date_key) DO UPDATE SET status = excluded.status, reason = excluded.reason,
            created_at = excluded.created_at, by_tool = excluded.by_tool`)
          .run(input.routineId, dateKey, status, reason ?? null, at, input.source === "tool" ? 1 : 0);
        return occurrenceOf(db.prepare("SELECT * FROM coach_routine_occurrences WHERE routine_id = ? AND date_key = ?")
          .get(input.routineId, dateKey) as unknown as OccurrenceRow);
      });
    },
    clearRoutineOccurrence(routineId, dateKey) {
      mustRoutine(routineId);
      const key = dateKeyOf(dateKey, "dateKey");
      if (!db.prepare("SELECT 1 AS ok FROM coach_routine_occurrences WHERE routine_id = ? AND date_key = ?").get(routineId, key)) return;
      mutate("routine.reopened", "routine", routineId, { dateKey: key }, () => {
        db.prepare("DELETE FROM coach_routine_occurrences WHERE routine_id = ? AND date_key = ?").run(routineId, key);
      });
    },

    recordCheckIn(input) {
      const id = randomUUID();
      const kind = input.mood === undefined ? "full" : "mood";
      const level = kind === "mood" ? [1, 3, 4, 5][intRange(input.mood, "mood", 1, 4) - 1]! : undefined;
      const energy = level ?? intRange(input.energy, "energy", 1, 5);
      const focus = level ?? intRange(input.focus, "focus", 1, 5);
      const note = optionalText(input.note, "note", REASON_MAX);
      return mutate("checkin.recorded", "checkin", id, { energy, focus }, (at) => {
        db.prepare("INSERT INTO coach_checkins (id, kind, energy, focus, note, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, kind, energy, focus, note ?? null, at);
        return checkInOf(db.prepare("SELECT * FROM coach_checkins WHERE id = ?").get(id) as unknown as CheckInRow);
      });
    },
    listCheckIns(input = {}) {
      const limit = intRange(input.limit ?? 50, "limit", 1, LIMIT_MAX);
      if (input.since !== undefined) {
        const since = optionalTime(input.since, "since")!;
        return (db.prepare("SELECT * FROM coach_checkins WHERE created_at >= ? ORDER BY created_at DESC, rowid DESC LIMIT ?").all(since, limit) as unknown as CheckInRow[]).map(checkInOf);
      }
      return (db.prepare("SELECT * FROM coach_checkins ORDER BY created_at DESC, rowid DESC LIMIT ?").all(limit) as unknown as CheckInRow[]).map(checkInOf);
    },

    recordReflection(input) {
      const id = randomUUID();
      const kind = enumValue(input.kind ?? "note", "kind", ["note", "daily", "weekly"] as const);
      const text = requiredText(input.text, "text", REFLECTION_MAX);
      const sourceSessionId = optionalText(input.sourceSessionId, "sourceSessionId", 200);
      return mutate("reflection.recorded", "reflection", id, { kind }, (at) => {
        db.prepare("INSERT INTO coach_reflections (id, kind, text, source_session_id, created_at) VALUES (?, ?, ?, ?, ?)").run(id, kind, text, sourceSessionId ?? null, at);
        return reflectionOf(db.prepare("SELECT * FROM coach_reflections WHERE id = ?").get(id) as unknown as ReflectionRow);
      });
    },
    dayReflection(dateKey) {
      const row = db.prepare("SELECT * FROM coach_reflections WHERE kind = 'note' AND source_session_id = ?").get(`day:${dateKey}`) as unknown as ReflectionRow | undefined;
      return row ? reflectionOf(row) : undefined;
    },
    upsertDayReflection(dateKey, text) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) throw err("invalid-input", "dateKey must be YYYY-MM-DD");
      const clean = requiredText(text, "text", REFLECTION_MAX);
      const marker = `day:${dateKey}`;
      return mutate("reflection.recorded", "reflection", marker, { kind: "note" }, (at) => {
        const found = db.prepare("SELECT id FROM coach_reflections WHERE kind = 'note' AND source_session_id = ?").get(marker) as unknown as { id: string } | undefined;
        const id = found?.id ?? randomUUID();
        if (found) db.prepare("UPDATE coach_reflections SET text = ?, created_at = ? WHERE id = ?").run(clean, at, id);
        else db.prepare("INSERT INTO coach_reflections (id, kind, text, source_session_id, created_at) VALUES (?, 'note', ?, ?, ?)").run(id, clean, marker, at);
        return reflectionOf(db.prepare("SELECT * FROM coach_reflections WHERE id = ?").get(id) as unknown as ReflectionRow);
      });
    },
    listReflections(limit = 50) {
      const bounded = intRange(limit, "limit", 1, LIMIT_MAX);
      return (db.prepare("SELECT * FROM coach_reflections ORDER BY created_at DESC LIMIT ?").all(bounded) as unknown as ReflectionRow[]).map(reflectionOf);
    },

    createInsight(input) {
      const id = randomUUID();
      const statement = requiredText(input.statement, "statement", SHORT_TEXT_MAX);
      const confidence = enumValue(input.confidence, "confidence", ["low", "medium", "high"] as const);
      if (!Array.isArray(input.evidence) || input.evidence.length === 0) throw err("invalid-input", "insight evidence is required");
      const evidence = input.evidence.map((item) => ({ eventSeq: intRange(item.eventSeq, "eventSeq", 1, Number.MAX_SAFE_INTEGER) }));
      return mutate("insight.created", "insight", id, { confidence }, (at) => {
        db.prepare("INSERT INTO coach_insights (id, statement, confidence, evidence, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'candidate', ?, ?)")
          .run(id, statement, confidence, JSON.stringify(evidence), at, at);
        return insightOf(db.prepare("SELECT * FROM coach_insights WHERE id = ?").get(id) as unknown as InsightRow);
      });
    },
    listInsights(status) {
      const rows = (status
        ? db.prepare("SELECT * FROM coach_insights WHERE status = ? ORDER BY updated_at DESC").all(status)
        : db.prepare("SELECT * FROM coach_insights ORDER BY updated_at DESC").all()) as unknown as InsightRow[];
      return rows.map(insightOf);
    },
    setInsightStatus(id, status) {
      const row = db.prepare("SELECT * FROM coach_insights WHERE id = ?").get(id) as unknown as InsightRow | undefined;
      if (!row) throw err("not-found", "insight not found");
      const next = enumValue(status, "status", ["candidate", "accepted", "rejected", "expired"] as const);
      if (row.status === next) return insightOf(row);
      return mutate("insight.status-changed", "insight", id, { status: next }, (at) => {
        db.prepare("UPDATE coach_insights SET status = ?, updated_at = ? WHERE id = ?").run(next, at, id);
        return insightOf(db.prepare("SELECT * FROM coach_insights WHERE id = ?").get(id) as unknown as InsightRow);
      });
    },

    createProposal(input) {
      const id = randomUUID();
      const type = enumValue(input.type, "type", ["goal", "commitment", "routine", "plan-change"] as const);
      const payload = validateJsonObject(input.payload);
      const practiceError = checkProposalPractice(type, payload);
      if (practiceError) throw practiceError;
      const reason = optionalText(input.reason, "reason", SHORT_TEXT_MAX);
      const sourceSessionId = optionalText(input.sourceSessionId, "sourceSessionId", 200);
      return mutate("proposal.created", "proposal", id, { type }, (at) => {
        db.prepare("INSERT INTO coach_proposals (id, type, payload, reason, status, source_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)")
          .run(id, type, JSON.stringify(payload), reason ?? null, sourceSessionId ?? null, at, at);
        return proposalOf(db.prepare("SELECT * FROM coach_proposals WHERE id = ?").get(id) as unknown as ProposalRow);
      });
    },
    listProposals(status) {
      const rows = (status
        ? db.prepare("SELECT * FROM coach_proposals WHERE status = ? ORDER BY updated_at DESC").all(status)
        : db.prepare("SELECT * FROM coach_proposals ORDER BY updated_at DESC").all()) as unknown as ProposalRow[];
      return rows.map(proposalOf);
    },
    countProposals(status) {
      const value = enumValue(status, "status", ["pending", "accepted", "rejected", "expired"] as const);
      const row = db.prepare("SELECT COUNT(*) AS n FROM coach_proposals WHERE status = ?").get(value) as unknown as { n: number };
      return Number(row.n);
    },
    setProposalStatus(id, status) {
      const row = db.prepare("SELECT * FROM coach_proposals WHERE id = ?").get(id) as unknown as ProposalRow | undefined;
      if (!row) throw err("not-found", "proposal not found");
      const next = enumValue(status, "status", ["pending", "accepted", "rejected", "expired"] as const);
      if (row.status === next) return proposalOf(row);
      return mutate("proposal.status-changed", "proposal", id, { status: next }, (at) => {
        db.prepare("UPDATE coach_proposals SET status = ?, updated_at = ? WHERE id = ?").run(next, at, id);
        return proposalOf(db.prepare("SELECT * FROM coach_proposals WHERE id = ?").get(id) as unknown as ProposalRow);
      });
    },

    listEvents(input = {}) {
      const where: string[] = [];
      const args: Array<string | number> = [];
      if (input.sinceSeq !== undefined) { where.push("seq > ?"); args.push(intRange(input.sinceSeq, "sinceSeq", 0, Number.MAX_SAFE_INTEGER)); }
      if (input.entityType) { where.push("entity_type = ?"); args.push(requiredText(input.entityType, "entityType", 80)); }
      if (input.entityId) { where.push("entity_id = ?"); args.push(requiredText(input.entityId, "entityId", 200)); }
      const limit = intRange(input.limit ?? 100, "limit", 1, LIMIT_MAX);
      args.push(limit);
      const sql = `SELECT * FROM coach_events${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY seq DESC LIMIT ?`;
      return (db.prepare(sql).all(...args) as unknown as EventRow[]).map(eventOf);
    },

    calendars() {
      return (db.prepare("SELECT source_id, account_id FROM coach_calendar_selection ORDER BY position").all() as unknown as Array<{ source_id: string; account_id: string }>)
        .map((row) => ({ sourceId: row.source_id, accountId: row.account_id }));
    },
    setCalendars(selected) {
      if (!Array.isArray(selected) || selected.length > COACH_CALENDARS_MAX) {
        throw err("invalid-input", `at most ${COACH_CALENDARS_MAX} calendars`);
      }
      const seen = new Set<string>();
      for (const item of selected) {
        if (!item || typeof item.sourceId !== "string" || typeof item.accountId !== "string" || !item.sourceId || !item.accountId) {
          throw err("invalid-input", "a calendar needs a sourceId and an accountId");
        }
        const key = JSON.stringify([item.sourceId, item.accountId]);
        if (seen.has(key)) throw err("invalid-input", "calendars must not repeat");
        seen.add(key);
      }
      transaction(() => {
        db.exec("DELETE FROM coach_calendar_selection");
        const insert = db.prepare("INSERT INTO coach_calendar_selection (position, source_id, account_id) VALUES (?, ?, ?)");
        selected.forEach((item, index) => { insert.run(index, item.sourceId, item.accountId); });
      });
      return store.calendars();
    },

    reminderPrefs() {
      const row = db.prepare("SELECT * FROM coach_reminder_prefs WHERE id = 1").get() as unknown as
        { enabled: number; task_lead_minutes: number | null; practice_lead_minutes: number | null; quiet_start: number | null; quiet_end: number | null } | undefined;
      if (!row) return { enabled: true, taskLeadMinutes: null, practiceLeadMinutes: null, quietHours: null };
      return {
        enabled: row.enabled !== 0,
        taskLeadMinutes: row.task_lead_minutes === null ? null : Number(row.task_lead_minutes),
        practiceLeadMinutes: row.practice_lead_minutes === null || row.practice_lead_minutes === undefined ? null : Number(row.practice_lead_minutes),
        quietHours: row.quiet_start === null || row.quiet_end === null
          ? null
          : { startMinute: Number(row.quiet_start), endMinute: Number(row.quiet_end) },
      };
    },
    setReminderPrefs(patch) {
      const before = store.reminderPrefs();
      let enabled = before.enabled;
      let lead = before.taskLeadMinutes;
      let practiceLead = before.practiceLeadMinutes;
      let quiet = before.quietHours;
      if (patch.enabled !== undefined) {
        if (typeof patch.enabled !== "boolean") throw err("invalid-input", "enabled must be a boolean");
        enabled = patch.enabled;
      }
      if (patch.taskLeadMinutes !== undefined) {
        const v = patch.taskLeadMinutes;
        if (v !== null && (typeof v !== "number" || !COACH_TASK_LEAD_MINUTES.includes(v))) {
          throw err("invalid-input", `taskLeadMinutes must be null or one of ${COACH_TASK_LEAD_MINUTES.join(", ")}`);
        }
        lead = v;
      }
      if (patch.practiceLeadMinutes !== undefined) {
        const v = patch.practiceLeadMinutes;
        if (v !== null && (typeof v !== "number" || !COACH_PRACTICE_LEAD_MINUTES.includes(v))) {
          throw err("invalid-input", `practiceLeadMinutes must be null or one of ${COACH_PRACTICE_LEAD_MINUTES.join(", ")}`);
        }
        practiceLead = v;
      }
      if (patch.quietHours !== undefined) {
        const v = patch.quietHours as { startMinute?: unknown; endMinute?: unknown } | null;
        if (v === null) quiet = null;
        else {
          const ok = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 1439;
          if (typeof v !== "object" || !ok(v.startMinute) || !ok(v.endMinute) || v.startMinute === v.endMinute) {
            throw err("invalid-input", "quietHours needs different startMinute and endMinute, each 0 to 1439, or null");
          }
          quiet = { startMinute: v.startMinute, endMinute: v.endMinute };
        }
      }
      db.prepare("UPDATE coach_reminder_prefs SET enabled = ?, task_lead_minutes = ?, practice_lead_minutes = ?, quiet_start = ?, quiet_end = ? WHERE id = 1")
        .run(enabled ? 1 : 0, lead, practiceLead, quiet?.startMinute ?? null, quiet?.endMinute ?? null);
      return store.reminderPrefs();
    },
    getPracticeNotice(routineId, dateKey) {
      const row = db.prepare("SELECT state, at FROM coach_practice_notices WHERE routine_id = ? AND date_key = ?")
        .get(routineId, dateKeyOf(dateKey, "dateKey")) as unknown as { state: "delivered" | "missed"; at: number } | undefined;
      return row ? { state: row.state, at: Number(row.at) } : undefined;
    },
    markPracticeNotice(routineId, dateKey, state) {
      mustRoutine(routineId);
      const result = db.prepare("INSERT OR IGNORE INTO coach_practice_notices (routine_id, date_key, state, at) VALUES (?, ?, ?, ?)")
        .run(routineId, dateKeyOf(dateKey, "dateKey"), state, now());
      return Number(result.changes) > 0;
    },

    countPracticeNoticesDelivered(window) {
      return Number((db.prepare("SELECT COUNT(*) AS n FROM coach_practice_notices WHERE state = 'delivered' AND at >= ? AND at < ?")
        .get(window.start, window.end) as unknown as { n: number }).n);
    },
    countRemindersDelivered(window) {
      return Number((db.prepare("SELECT COUNT(*) AS n FROM coach_commitments WHERE reminder_delivered_at >= ? AND reminder_delivered_at < ?")
        .get(new Date(window.start).toISOString(), new Date(window.end).toISOString()) as unknown as { n: number }).n);
    },

    getOutreach(id) {
      const row = db.prepare("SELECT * FROM coach_outreach WHERE id = ?").get(id) as unknown as OutreachRow | undefined;
      return row ? outreachOf(row) : undefined;
    },
    findOutreachByKey(key) {
      const row = db.prepare("SELECT * FROM coach_outreach WHERE key = ?").get(key) as unknown as OutreachRow | undefined;
      return row ? outreachOf(row) : undefined;
    },
    listOutreach(input = {}) {
      const where: string[] = [];
      const args: Array<string | number> = [];
      if (input.kind) { where.push("kind = ?"); args.push(input.kind); }
      if (input.dateKey) { where.push("date_key = ?"); args.push(dateKeyOf(input.dateKey, "dateKey")); }
      if (input.status) { where.push("status = ?"); args.push(input.status); }
      if (input.sinceMs !== undefined) { where.push("due_at >= ?"); args.push(input.sinceMs); }
      args.push(intRange(input.limit ?? 60, "limit", 1, LIMIT_MAX));
      const sql = `SELECT * FROM coach_outreach${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY due_at DESC, id DESC LIMIT ?`;
      return (db.prepare(sql).all(...args) as unknown as OutreachRow[]).map(outreachOf);
    },
    createOutreach(input) {
      const existing = store.findOutreachByKey(input.key);
      if (existing) return { row: existing, created: false };
      const id = randomUUID();
      db.prepare("INSERT INTO coach_outreach (id, kind, key, routine_id, date_key, due_at, status, reason, payload, sent_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, input.kind, input.key, input.routineId ?? null, dateKeyOf(input.dateKey, "dateKey"), Math.trunc(input.dueAt),
          input.status ?? "pending", input.reason ?? null, JSON.stringify(validateJsonObject(input.payload ?? {})),
          input.sentAt ?? null, input.expiresAt ?? null);
      return { row: store.getOutreach(id)!, created: true };
    },
    markOutreach(id, patch) {
      db.prepare("UPDATE coach_outreach SET status = ?, reason = ?, sent_at = COALESCE(?, sent_at) WHERE id = ?")
        .run(patch.status, patch.reason ?? null, patch.status === "sent" ? patch.sentAt ?? now() : null, id);
      return store.getOutreach(id);
    },
    answerOutreach(id, input) {
      const result = db.prepare("UPDATE coach_outreach SET action = ?, acted_at = ?, outcome_message = ? WHERE id = ? AND action IS NULL")
        .run(input.action, now(), input.message.slice(0, 200), id);
      return Number(result.changes) > 0;
    },
    moments() {
      const rows = db.prepare("SELECT kind, enabled, minute_of_day, weekday FROM coach_moments ORDER BY kind").all() as unknown as
        Array<{ kind: CoachMomentKind; enabled: number; minute_of_day: number; weekday: number | null }>;
      return rows.map((row) => ({
        kind: row.kind, enabled: Number(row.enabled) === 1, minuteOfDay: Number(row.minute_of_day),
        ...(row.weekday !== null ? { weekday: Number(row.weekday) } : {}),
      }));
    },
    setMoment(input) {
      const kind = enumValue(input.kind, "kind", ["morning", "evening", "weekly"] as const);
      if (typeof input.enabled !== "boolean") throw err("invalid-input", "enabled must be true or false");
      const minute = intRange(input.minuteOfDay, "minuteOfDay", 0, 1439);
      const weekday = kind === "weekly" ? intRange(input.weekday ?? 0, "weekday", 0, 6) : null;
      db.prepare("INSERT INTO coach_moments (kind, enabled, minute_of_day, weekday) VALUES (?, ?, ?, ?) ON CONFLICT(kind) DO UPDATE SET enabled = excluded.enabled, minute_of_day = excluded.minute_of_day, weekday = excluded.weekday")
        .run(kind, input.enabled ? 1 : 0, minute, weekday);
      return store.moments().find((moment) => moment.kind === kind)!;
    },
    momentsMigrated() {
      return db.prepare("SELECT 1 AS x FROM coach_kv WHERE key = 'moments:migrated'").get() !== undefined;
    },
    markMomentsMigrated() {
      db.prepare("INSERT INTO coach_kv (key, value) VALUES ('moments:migrated', '1') ON CONFLICT(key) DO NOTHING").run();
    },
    getWeekByKey(weekKey) {
      const row = db.prepare("SELECT * FROM coach_weeks WHERE week_key = ?").get(weekKey) as unknown as WeekRow | undefined;
      return row ? weekOf(row) : undefined;
    },
    getWeek(id) {
      const row = db.prepare("SELECT * FROM coach_weeks WHERE id = ?").get(id) as unknown as WeekRow | undefined;
      return row ? weekOf(row) : undefined;
    },
    listWeeks(limit = 12) {
      const bounded = Math.min(Math.max(1, Math.trunc(Number(limit)) || 12), 104);
      return (db.prepare("SELECT * FROM coach_weeks ORDER BY week_key DESC, created_at DESC LIMIT ?").all(bounded) as unknown as WeekRow[]).map(weekOf);
    },
    createWeek(input) {
      const weekKey = requiredText(input.weekKey, "weekKey", 16);
      const payload = validateJsonObject(input.payload);
      const found = db.prepare("SELECT * FROM coach_weeks WHERE week_key = ?").get(weekKey) as unknown as WeekRow | undefined;
      if (found) return { week: weekOf(found), created: false };
      const id = randomUUID();
      db.prepare("INSERT INTO coach_weeks (id, week_key, payload, created_at) VALUES (?, ?, ?, ?)").run(id, weekKey, JSON.stringify(payload), now());
      return { week: weekOf(db.prepare("SELECT * FROM coach_weeks WHERE id = ?").get(id) as unknown as WeekRow), created: true };
    },
    acceptWeek(id) {
      const row = db.prepare("SELECT * FROM coach_weeks WHERE id = ?").get(id) as unknown as WeekRow | undefined;
      if (!row) throw err("not-found", "week not found");
      if (row.accepted_at === null) db.prepare("UPDATE coach_weeks SET accepted_at = ? WHERE id = ?").run(now(), id);
      return weekOf(db.prepare("SELECT * FROM coach_weeks WHERE id = ?").get(id) as unknown as WeekRow);
    },
    lastActivityAt() {
      // Person-made records only. A reflection written by a scheduled chat run
      // is kind "daily"/"weekly"; a day the model's tool resolved is `by_tool`;
      // the person's own words are counted from the chat itself
      // (`taskReminders.ts`). Practice results are written by the person-facing
      // result routes only.
      const row = db.prepare(`SELECT MAX(v) AS at FROM (
        SELECT MAX(updated_at) AS v FROM coach_practice_results
        UNION ALL SELECT MAX(created_at) FROM coach_routine_occurrences WHERE by_tool = 0
        UNION ALL SELECT MAX(created_at) FROM coach_checkins
        UNION ALL SELECT MAX(created_at) FROM coach_commitments WHERE source = 'user'
        UNION ALL SELECT MAX(completed_at) FROM coach_commitments
        UNION ALL SELECT MAX(created_at) FROM coach_reflections WHERE kind = 'note'
        UNION ALL SELECT MAX(updated_at) FROM coach_insights WHERE status IN ('accepted','rejected')
        UNION ALL SELECT MAX(updated_at) FROM coach_proposals WHERE status IN ('accepted','rejected')
        UNION ALL SELECT MAX(acted_at) FROM coach_outreach WHERE action IS NOT NULL AND action <> 'not-now'
        UNION ALL SELECT MAX(accepted_at) FROM coach_weeks
      )`).get() as unknown as { at: number | null };
      return row.at === null ? 0 : Number(row.at);
    },
    locale() {
      const row = db.prepare("SELECT value FROM coach_kv WHERE key = 'locale'").get() as unknown as { value: string } | undefined;
      return row?.value;
    },
    setLocale(locale) {
      if (!/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/.test(locale)) throw err("invalid-input", "locale must be a language tag");
      db.prepare("INSERT INTO coach_kv (key, value) VALUES ('locale', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(locale);
    },

    kvGet(key) {
      const row = db.prepare("SELECT value FROM coach_kv WHERE key = ?").get(key) as unknown as { value: string } | undefined;
      return row?.value;
    },
    kvSet(key, value) {
      if (key.length > 200 || value.length > 2000) throw err("invalid-input", "kv entry too large");
      db.prepare("INSERT INTO coach_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
    },

    close() { db.close(); },
  };

  return store;
}
