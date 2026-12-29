import { createCoachTransport, type CoachTransport } from "./scopedTransport.ts";

export interface CoachProfileDto {
  tone: "supportive" | "balanced" | "direct";
  initiative: "reactive" | "balanced" | "proactive";
  timeZone: string;
  challengeAssumptions: boolean;
  onboardingState: "new" | "started" | "complete";
  updatedAt: number;
  onboardingCompletedAt?: number;
  /** Absent for a person who never started a plan; "active" after "Start the plan". */
  rhythm?: "active" | "moderate" | "off";
  rhythmConsentAt?: number;
}

export interface CoachStepDto { title: string; minutes?: number; sets?: number; reps?: number; /** What `reps` counts ("pages", "відгуки"). */ unit?: string; cue?: string }
export interface CoachEasyVersionDto { minutes: number; summary: string }
export interface CoachGoalMeasureDto {
  label: string;
  unit?: string;
  baseline: number;
  target: number;
  /** Latest logged entry. */
  current?: number;
  currentAt?: number;
}
export interface CoachMeasureEntryDto { id: string; goalId: string; value: number; note?: string; createdAt: number }

export interface CoachWeekDayDto {
  /** Local `YYYY-MM-DD`. */
  dateKey: string;
  /** 0 = Sunday. */
  weekday: number;
  due: number;
  done: number;
  status: "done" | "partial" | "missed" | "rest" | "open";
}

/** A day of `weekAhead`: the same statuses plus `future` for days after today. */
export interface CoachWeekAheadDayDto extends Omit<CoachWeekDayDto, "status"> {
  status: CoachWeekDayDto["status"] | "future";
}

export interface CoachRegularityDto {
  /** 0–100, or null with no planned day in the window. */
  pct: number | null;
  planned: number;
  practiced: number;
}

export interface CoachMonthDayDto {
  dateKey: string;
  weekday: number;
  due: number;
  done: number;
  state: "done" | "partial" | "missed" | "rest" | "future" | "open";
}

export interface CoachMilestoneDto {
  pct: number;
  reachedAt: number | null;
  dateKey: string | null;
}

export interface CoachProjectionDto {
  at: number | null;
  dateKey: string | null;
  reason: "too-few-entries" | "too-short-span" | "no-trend" | "away-from-target" | "reached" | "too-far" | null;
}

export interface CoachPracticeDayDto { dateKey: string; due: boolean; done: boolean; skipped: boolean }

/** `GET /api/personal-coach/path`. */
export interface CoachPathDto {
  date: string;
  goal: {
    id: string;
    title: string;
    measure: { label: string; unit?: string; baseline: number; target: number };
    current: number | null;
    progressPct: number | null;
    series: { at: number; dateKey: string; value: number }[];
    milestones: CoachMilestoneDto[];
    projection: CoachProjectionDto;
  } | null;
  regularity: { last30: CoachRegularityDto; month: CoachRegularityDto; bestWeekday: number | null };
  month: { month: string; days: CoachMonthDayDto[] };
  practices: {
    routineId: string;
    title: string;
    days: CoachPracticeDayDto[];
    /** Monday to Sunday of this week, days ahead included. Absent from an older server, as the two below. */
    week?: CoachPracticeDayDto[];
    /** The nearest day it is still for; null while it rests. */
    next?: string | null;
  }[];
  /** Steps finished since Monday. */
  finished?: { id: string; goalId?: string; dateKey: string }[];
}

export interface CoachPlanStartDto {
  profile: CoachProfileDto;
  accepted: string[];
  skipped: string[];
  reminders: { evening: boolean; weekly: boolean };
}

interface CoachSettingsDto {
  revision: number;
  profile: CoachProfileDto;
}

export type CoachSettingsPatch = Partial<Pick<
  CoachProfileDto,
  "tone" | "initiative" | "timeZone" | "challengeAssumptions" | "rhythm"
>>;

/** A notification button as the host knows it. */
export interface CoachNoticeActionDto { id: string; title: string; mode: "background" | "open" }

/** One message the coach wrote first today; the Today card's rows. */
export interface CoachOutreachCardDto {
  id: string;
  kind: "after-skip" | "easy-later" | "silence" | "morning" | "evening" | "weekly";
  title: string;
  body: string;
  /** When it was sent, epoch ms. */
  at: number;
  actions: CoachNoticeActionDto[];
  /** The weekly card: the built week it points to; absent when that week had no records. */
  weekId?: string;
  /** The evening card: what the day's records say, as items; `body` stays for notices and old clients. */
  evening?: { items: Array<{ title: string; state: "done" | "left"; detail: string }>; doneCount: number; leftCount: number };
  /** Set after a button was pressed anywhere; the card shows this line. */
  answered?: { actionId: string; message: string };
}

/** What pressing a button did (the same answer the notification gets). */
export interface CoachActionOutcomeDto {
  actionId: string;
  status: "done" | "answered" | "stale";
  message?: string;
  open?: { projectId: string; sessionId?: string; intent?: string };
}

interface CoachResetDto {
  revision: number;
  resetAt: number;
  profile: CoachProfileDto;
}

export interface CoachReminderSettingsDto {
  dailyCheckIn: { enabled: boolean; minuteOfDay: number };
  weeklyReview: { enabled: boolean; day: number; minuteOfDay: number };
  /** Absent from a server older than the evening wrap-up. */
  eveningWrapUp?: { enabled: boolean; minuteOfDay: number };
  timeZone: string;
}

/** Notification preferences of the project; always present, kept in the Coach store. */
export interface CoachReminderPrefsDto {
  enabled: boolean;
  /** Minutes before a task's time; `null` is Off. */
  taskLeadMinutes: number | null;
  /** Minutes before a practice; `null` is Off. Absent from an older server. */
  practiceLeadMinutes?: number | null;
  quietHours: { startMinute: number; endMinute: number } | null;
}

export interface CoachRemindersDto {
  settings?: CoachReminderSettingsDto;
  prefs?: CoachReminderPrefsDto;
  /** How actively the coach leads; absent before a plan was started. */
  rhythm?: "active" | "moderate" | "off";
}

export interface CoachReminderPatch {
  dailyCheckIn: boolean;
  dailyMinuteOfDay: number;
  weeklyReview: boolean;
  weeklyDay: number;
  weeklyMinuteOfDay: number;
  eveningWrapUp?: boolean;
  eveningMinuteOfDay?: number;
}

export type CoachReminderPrefsPatch = Partial<CoachReminderPrefsDto>;

export interface CoachCalendarSelectionDto { sourceId: string; accountId: string; missing?: true }
export interface CoachCalendarOfferDto {
  sourceId: string;
  label: string;
  accounts: Array<{ id: string; label: string }>;
  /** The source could not answer; its accounts are unknown. */
  unavailable?: true;
}
/** `GET|PUT /calendars`: what the person may choose and what is chosen. */
export interface CoachCalendarsDto { available: CoachCalendarOfferDto[]; selected: CoachCalendarSelectionDto[] }

export interface CoachGoalDto {
  id: string;
  areaId?: string;
  title: string;
  desiredOutcome?: string;
  why?: string;
  status: "active" | "paused" | "completed" | "cancelled";
  priority: 1 | 2 | 3;
  targetAt?: number;
  measure?: CoachGoalMeasureDto;
}

/** Why a practice waits, in the words the person said it with. */
export interface CoachHeldDto {
  reason: string;
  since: number;
  scope: "today" | "until_better";
  /** The local day to look at it again. */
  reviewOn?: string;
  /** Only a doctor's word lifts it: no easier version either. */
  doctor?: true;
  /** After strong pain: no easier version until the person has answered how it is now. */
  whole?: true;
}

export interface CoachCommitmentDto {
  id: string;
  goalId?: string;
  title: string;
  status: "open" | "done" | "skipped" | "cancelled";
  plannedFor?: number;
  dueAt?: number;
  estimateMinutes?: number;
  lastReason?: string;
  /** Set by edit/reschedule when a pending reminder had to be dropped. */
  reminderCleared?: true;
  completedAt?: number;
  steps?: CoachStepDto[];
  easy?: CoachEasyVersionDto;
  /** At most one; `at` is an ISO instant. */
  reminder?: { at: string; state: "pending" | "delivered" | "missed" } | null;
  /** Not offered now for the sake of health; done and written down it can still be. */
  held?: CoachHeldDto;
}

export interface CoachRoutineDto {
  id: string;
  goalId?: string;
  title: string;
  cadence:
    | { kind: "daily" }
    | { kind: "weekly"; days: number[] }
    | { kind: "interval"; everyDays: number };
  preferredMinuteOfDay?: number;
  status: "active" | "paused" | "archived";
  minutes?: number;
  steps?: CoachStepDto[];
  easy?: CoachEasyVersionDto;
  createdAt?: number;
}

/** `null` takes the hour or the length away; "archived" takes the practice out of the plan. */
export interface CoachRoutinePatch {
  title?: string;
  cadence?: CoachRoutineDto["cadence"];
  preferredMinuteOfDay?: number | null;
  minutes?: number | null;
  status?: CoachRoutineDto["status"];
}

export interface CoachCheckInDto {
  id: string;
  energy: number;
  focus: number;
  note?: string;
  kind?: "full" | "mood";
  createdAt: number;
}

export interface CoachInsightDto {
  id: string;
  statement: string;
  confidence: "low" | "medium" | "high";
  evidence: Array<{ eventSeq: number }>;
  status: "candidate" | "accepted" | "rejected" | "expired";
  createdAt: number;
  updatedAt: number;
}

export interface CoachProposalDto {
  id: string;
  type: "goal" | "commitment" | "routine" | "routine-change" | "plan-change";
  payload: Record<string, unknown>;
  reason?: string;
  status: "pending" | "accepted" | "rejected" | "expired";
  /** The newer suggestion that took its place. */
  replacedBy?: string;
  sourceSessionId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface CoachProposalApplicationDto {
  type: "goal" | "commitment" | "routine" | "plan";
  id: string;
  appliedAt: number;
}

interface CoachProposalDecisionDto {
  proposal: CoachProposalDto;
  application?: CoachProposalApplicationDto;
}

type CoachOccurrenceStatusDto = "done" | "skipped";

export interface CoachDueRoutineDto {
  routine: CoachRoutineDto;
  dateKey: string;
  /** Absent means the day is still open. */
  status?: CoachOccurrenceStatusDto;
  held?: CoachHeldDto;
}

/**
 * Today, attention and upcoming are separate concepts on the wire, so no
 * component has to guess whether an action belongs to the day it is rendering.
 */
export interface CoachHomeDto {
  /** The Coach project's current name, for the page heading. */
  projectName?: string;
  /** What the coach wrote first today; absent from an older server. */
  fromCoach?: CoachOutreachCardDto[];
  /** The day ring: the same numbers as `today.count`. Absent from an older server. */
  ring?: { done: number; due: number };
  /** The line under the ring, in the UI language; null when no template applies. */
  phrase?: { id: string; text: string } | null;
  revision: number;
  date: string;
  profile: CoachProfileDto;
  today: {
    focus?: CoachCommitmentDto;
    actions: CoachCommitmentDto[];
    total: number;
    routines: CoachDueRoutineDto[];
    /** Done today, newest first (CONTRACT §1). */
    done?: CoachCommitmentDto[];
    /** Done and total for the caption; the only source of "X of Y". */
    count?: { done: number; total: number };
    /** The person's one line about today; absent when none. */
    reflection?: { text: string; at: number };
  };
  /** Titles of the goals the projection references. */
  goalTitles?: Record<string, string>;
  /** Whether the person chose calendars to plan around. */
  calendar?: { enabled: boolean };
  /** What waits because of health, whichever day it falls on. */
  held?: Array<CoachHeldDto & { id: string; title: string }>;
  attention: {
    overdue: CoachCommitmentDto[];
    overdueTotal: number;
    overloaded: boolean;
  };
  upcoming: {
    next?: CoachCommitmentDto;
    items: CoachCommitmentDto[];
    total: number;
  };
  activeGoals: CoachGoalDto[];
  activeGoalTotal: number;
  checkIn?: CoachCheckInDto;
  /** Seven local days, oldest first; the last is today. Absent from an older server. */
  week?: CoachWeekDayDto[];
  /** The current local Monday–Sunday week, Monday first; days after today are `future`. Absent from an older server. */
  weekAhead?: CoachWeekAheadDayDto[];
  insight?: CoachInsightDto;
  suggestionCount: number;
  reviewDue: boolean;
  /** The newest built weekly summary; absent before the first. */
  latestWeek?: { id: string; weekKey: string; createdAt: number; acceptedAt?: number };
}

export interface CoachSessionOptions {
  resume?: boolean;
  /** The day's conversation (CONTRACT §6). */
  day?: boolean;
  /** The one conversation with the coach: the server adds a hidden state block to each send. */
  thread?: boolean;
  /** One id per composed message; reused when the same draft is retried. */
  clientId?: string;
  text?: string;
  timeZone?: string;
}

export interface CoachSessionReply {
  sessionId: string;
  resumed?: boolean;
  startError?: string;
  dayKey?: string;
}

export interface CoachConversationDto {
  sessionId: string;
  kind: "day" | "checkin" | "review" | "other";
  dayKey: string;
  title: string;
  updatedAt: number;
  busy: boolean;
  preview?: string;
  previewAt?: number;
}

export interface CoachWhisperDto { sessionId: string; text: string; at: number; replying: boolean }

export interface CoachConversationsDto {
  today: string;
  conversations: CoachConversationDto[];
  whisper?: CoachWhisperDto;
}

export interface CoachCalendarEventDto {
  id: string;
  title: string;
  /** ISO instant, or `YYYY-MM-DD` for an all-day event. */
  start: string;
  end: string;
  allDay: boolean;
  busy?: boolean;
  status?: string;
}

export interface CoachCalendarDayDto {
  day: string;
  timeZone: string;
  events: CoachCalendarEventDto[];
  complete?: boolean;
  /** Selected accounts that could not be read. */
  unavailable?: Array<{ sourceId: string; accountId: string }>;
}

export type CoachFeel = "easy" | "ok" | "hard";
export type CoachRunAmount = { minutes: number } | { reps: number; sets?: number; unit?: string };
export interface CoachPracticeResultDto {
  id: string; kind: "routine" | "commitment"; itemId: string; date: string;
  outcome: "done" | "partial" | "easy";
  stepsDone?: number; stepsTotal?: number; activeSeconds?: number;
  feel?: CoachFeel; note?: string;
  measure?: { goalId: string; label: string; unit?: string; value: number; entryId: string };
  measureField?: { goalId: string; label: string; unit?: string; baseline: number; target: number; last?: number; expanded: boolean };
  offerState?: "accepted" | "declined";
  adjustment?: { stepIndex?: number; title: string; from: CoachRunAmount; to: CoachRunAmount };
  createdAt: number; updatedAt: number;
}
export type CoachRunHeadline =
  | { kind: "goalReached"; value: number; target: number; unit?: string }
  | { kind: "comeback" }
  | { kind: "best"; value: number; previous: number; unit?: string }
  | { kind: "better"; value: number; previous: number; unit?: string }
  | { kind: "milestone"; pct: 25 | 50 | 75; value: number; target: number; unit?: string }
  | { kind: "partial"; stepsDone: number; stepsTotal: number }
  | { kind: "easy" }
  | { kind: "week"; done: number; due: number }
  | { kind: "first" }
  | { kind: "logged"; title: string; minutes?: number };
export interface CoachRunOffer {
  direction: "up" | "down"; reason: "easyTwice" | "okThrice" | "hardTwice";
  stepIndex?: number; title: string; from: CoachRunAmount; to: CoachRunAmount;
}
export interface CoachRunWeekDay { date: string; state: "done" | "partial" | "easy" | "missed" | "rest" | "open" }
export interface CoachResultResponse {
  result: CoachPracticeResultDto;
  reply: { headline: CoachRunHeadline; offer?: CoachRunOffer };
  week?: CoachRunWeekDay[];
}
export interface CoachResultInput {
  kind: "routine" | "commitment"; id: string; date?: string; outcome: "done" | "partial" | "easy";
  stepsDone?: number; stepsTotal?: number; activeSeconds?: number;
}
export interface CoachResultPatch { feel?: CoachFeel | null; note?: string | null; measureValue?: number | null }
export type CoachOfferAnswer = { accept: true; stepIndex?: number; to: CoachRunAmount } | { accept: false };

export interface CoachRematchDto {
  devices: Array<{ id: string; name: string; platform: string; appVersion: string; createdAt: number; lastSeenAt: number }>;
  lastSyncAt?: number;
  /** Whether the last snapshot carried health totals. */
  health?: boolean;
}

export interface CoachApi {
  /** The Coach project this API acts in. */
  readonly projectId: string;
  home(): Promise<CoachHomeDto>;
  /** The goal path: series, milestones, regularity. Absent from an older server. */
  path?(goalId?: string): Promise<CoachPathDto>;
  /** The weekly summaries (newest first), one summary, and its two actions. Absent from an older server. */
  weeks?(limit?: number): Promise<{ weeks: CoachWeekListItemDto[] }>;
  week?(id: string): Promise<CoachWeekDto>;
  acceptWeek?(id: string): Promise<CoachWeekAcceptDto>;
  discussWeek?(id: string): Promise<CoachSessionReply>;
  settings(): Promise<CoachSettingsDto>;
  updateSettings(patch: CoachSettingsPatch): Promise<CoachProfileDto>;
  resetState(): Promise<CoachResetDto>;
  /** The phones with the REMATCH app that share with this coach. */
  rematch(): Promise<CoachRematchDto>;
  /** A link that connects one phone, once, for ten minutes. */
  rematchCode(): Promise<{ link: string; expiresAt: number }>;
  rematchDisconnect(id: string): Promise<Pick<CoachRematchDto, "devices">>;
  reminders(): Promise<CoachRemindersDto>;
  updateReminders(patch: CoachReminderPatch): Promise<CoachRemindersDto>;
  updateReminderPrefs(patch: CoachReminderPrefsPatch): Promise<CoachRemindersDto>;
  /** The person's one line about today (the evening card); absent from an older server. */
  saveDayLine?(text: string): Promise<{ text: string; at: number }>;
  /** A button of a "From your coach" card: the same handler the notification uses. */
  outreachAction(id: string, actionId: string): Promise<CoachActionOutcomeDto>;
  /** The UI language, so the server writes outreach in it. */
  reportLocale(locale: string): Promise<{ locale?: string }>;
  calendars(): Promise<CoachCalendarsDto>;
  selectCalendars(selected: Array<{ sourceId: string; accountId: string }>): Promise<CoachCalendarsDto>;
  completeCommitment(id: string, options?: { variant?: "easy" }): Promise<CoachCommitmentDto>;
  skipCommitment(id: string, reason?: string): Promise<CoachCommitmentDto>;
  recordCheckIn(input: { energy: number; focus: number; note?: string }): Promise<CoachCheckInDto>;
  /** One-tap mood (1 low … 4 great); the server derives energy and focus. */
  recordMood(mood: 1 | 2 | 3 | 4): Promise<CoachCheckInDto>;
  createSession(title?: string, options?: CoachSessionOptions): Promise<CoachSessionReply>;
  /** `GET /thread`: the live coach thread, or `null` before the first message. Older servers lack it. */
  thread?(): Promise<{ sessionId: string | null }>;
  insight(id: string): Promise<CoachInsightDto>;
  setInsightStatus(id: string, action: "accept" | "reject" | "forget"): Promise<CoachInsightDto>;
  proposal(id: string): Promise<CoachProposalDto>;
  acceptProposal(id: string): Promise<CoachProposalDecisionDto>;
  rejectProposal(id: string): Promise<CoachProposalDecisionDto>;
  resolveRoutineDay(id: string, action: "done" | "skip" | "reopen", reason?: string): Promise<unknown>;
  /** `POST /results`: records one practice run (upsert by kind, item and day). */
  recordResult(input: CoachResultInput): Promise<CoachResultResponse>;
  /** `PATCH /results/:id`: how it felt, a note, or the measure value. */
  updateResult(id: string, patch: CoachResultPatch): Promise<CoachResultResponse>;
  /** `POST /results/:id/offer`: accept or decline the coach's suggestion. */
  answerOffer(id: string, answer: CoachOfferAnswer): Promise<CoachResultResponse>;
  /** `DELETE /results/:id`: reopens the item for that day. */
  deleteResult(id: string): Promise<{ ok: true }>;
}

/** The API of ONE Coach project: every call carries its `projectId`. */
export function createCoachApi(projectId: string, api: CoachTransport = createCoachTransport(projectId)): CoachApi {
  const insightPath = (id: string) => `/api/personal-coach/insights/${encodeURIComponent(id)}`;
  const proposalPath = (id: string) => `/api/personal-coach/proposals/${encodeURIComponent(id)}`;
  return {
    projectId,
    home: () => api.get<CoachHomeDto>("/api/personal-coach/home"),
    settings: () => api.get<CoachSettingsDto>("/api/personal-coach/settings"),
    updateSettings: (patch) => api.put<CoachProfileDto>("/api/personal-coach/settings", patch),
    rematch: () => api.get<CoachRematchDto>("/api/personal-coach/rematch"),
    rematchCode: () => api.post<{ link: string; expiresAt: number }>("/api/personal-coach/rematch/code", {}),
    rematchDisconnect: (id) => api.delete<Pick<CoachRematchDto, "devices">>(`/api/personal-coach/rematch/devices/${encodeURIComponent(id)}`),
    resetState: () => api.post<CoachResetDto>("/api/personal-coach/reset", {}),
    path: (goalId) => api.get<CoachPathDto>(goalId ? `/api/personal-coach/path?goalId=${encodeURIComponent(goalId)}` : "/api/personal-coach/path"),
    weeks: (limit) => api.get<{ weeks: CoachWeekListItemDto[] }>(limit ? `/api/personal-coach/weeks?limit=${limit}` : "/api/personal-coach/weeks"),
    week: (id) => api.get<CoachWeekDto>(`/api/personal-coach/weeks/${encodeURIComponent(id)}`),
    acceptWeek: (id) => api.post<CoachWeekAcceptDto>(`/api/personal-coach/weeks/${encodeURIComponent(id)}/accept`, {}),
    discussWeek: (id) => api.post<CoachSessionReply>(`/api/personal-coach/weeks/${encodeURIComponent(id)}/discuss`, {}),
    reminders: () => api.get<CoachRemindersDto>("/api/personal-coach/reminders"),
    updateReminders: (patch) => api.put<CoachRemindersDto>("/api/personal-coach/reminders", patch),
    updateReminderPrefs: (patch) => api.put<CoachRemindersDto>("/api/personal-coach/reminders/prefs", patch),
    saveDayLine: (text) => api.post<{ text: string; at: number }>("/api/personal-coach/reflections/day", { text }),
    outreachAction: (id, actionId) => api.post<CoachActionOutcomeDto>(`/api/personal-coach/outreach/${encodeURIComponent(id)}/action`, { actionId }),
    reportLocale: (locale) => api.put<{ locale?: string }>("/api/personal-coach/locale", { locale }),
    calendars: () => api.get<CoachCalendarsDto>("/api/personal-coach/calendars"),
    selectCalendars: (selected) => api.put<CoachCalendarsDto>("/api/personal-coach/calendars", { selected }),
    completeCommitment: (id, options) => api.post<CoachCommitmentDto>(
      `/api/personal-coach/commitments/${encodeURIComponent(id)}/complete`,
      options?.variant ? { variant: options.variant } : {},
    ),
    skipCommitment: (id, reason) => api.post<CoachCommitmentDto>(
      `/api/personal-coach/commitments/${encodeURIComponent(id)}/skip`,
      reason ? { reason } : {},
    ),
    recordCheckIn: (input) => api.post<CoachCheckInDto>("/api/personal-coach/checkins", input),
    recordMood: (mood) => api.post<CoachCheckInDto>("/api/personal-coach/checkins", { mood }),
    createSession: (title, options) => api.post<CoachSessionReply>(
      "/api/personal-coach/session",
      { ...(title ? { title } : {}), ...options },
    ),
    thread: () => api.get<{ sessionId: string | null }>("/api/personal-coach/thread"),
    insight: (id) => api.get<CoachInsightDto>(insightPath(id)),
    setInsightStatus: (id, action) => api.post<CoachInsightDto>(`${insightPath(id)}/${action}`, {}),
    proposal: (id) => api.get<CoachProposalDto>(proposalPath(id)),
    acceptProposal: (id) => api.post<CoachProposalDecisionDto>(`${proposalPath(id)}/accept`, {}),
    rejectProposal: (id) => api.post<CoachProposalDecisionDto>(`${proposalPath(id)}/reject`, {}),
    // The local day is resolved server-side from the Coach time zone, so a
    // stale tab or a travelling device can never resolve the wrong day.
    resolveRoutineDay: (id, action, reason) => api.post<unknown>(
      `/api/personal-coach/routines/${encodeURIComponent(id)}/${action}`,
      reason ? { reason } : {},
    ),
    recordResult: (input) => api.post<CoachResultResponse>("/api/personal-coach/results", input),
    updateResult: (id, patch) => api.patch<CoachResultResponse>(`/api/personal-coach/results/${encodeURIComponent(id)}`, patch),
    answerOffer: (id, answer) => api.post<CoachResultResponse>(`/api/personal-coach/results/${encodeURIComponent(id)}/offer`, answer),
    deleteResult: (id) => api.delete<{ ok: true }>(`/api/personal-coach/results/${encodeURIComponent(id)}`),
  };
}

// --- weekly summary (`GET/POST /api/personal-coach/weeks…`) ---------------------

export type CoachWeekDayState = "done" | "partial" | "missed" | "rest" | "future" | "open";

export interface CoachWeekProposalDto {
  id: string;
  kind: "time" | "raise" | "easy";
  routineId: string;
  summary: string;
  reason: string;
  /** Current status of the pending proposal behind it (`missing` when it was deleted). */
  status?: "pending" | "accepted" | "rejected" | "expired" | "missing";
}

export type CoachWeekCardDto =
  | { id: "days"; practiceDays: number; plannedDays: number; phrase: string;
      days: { dateKey: string; weekday: number; due: number; done: number; state: CoachWeekDayState }[] }
  | { id: "goal"; goalId: string; title: string; label: string; unit?: string; baseline: number; target: number;
      start: number | null; end: number | null; delta: number | null;
      series: { at: number; dateKey: string; value: number }[] }
  | { id: "best"; day: { dateKey: string; done: number } | null; practice: { routineId: string; title: string; doneDays: number } | null }
  | { id: "observation"; kind: "morning" | "evening"; morningMinutes: number; eveningMinutes: number; records: number; text: string }
  | { id: "focus"; proposals: CoachWeekProposalDto[] };

/** `GET /weeks/:id`. The goal and observation cards are absent when the data does not support them. */
export interface CoachWeekDto {
  id: string;
  weekKey: string;
  from: string;
  to: string;
  timeZone: string;
  locale: string;
  createdAt: number;
  acceptedAt?: number;
  cards: CoachWeekCardDto[];
}

/** One row of `GET /weeks`, newest first. */
export interface CoachWeekListItemDto {
  id: string;
  weekKey: string;
  from: string;
  to: string;
  createdAt: number;
  acceptedAt?: number;
  headline: { practiceDays: number; plannedDays: number; goal?: { label: string; unit?: string; delta: number | null } };
  pendingProposals: number;
}

/** `POST /weeks/:id/accept`: newly accepted proposals and the ones left as they were. */
export interface CoachWeekAcceptDto {
  id: string;
  acceptedAt?: number;
  accepted: string[];
  skipped: { id: string; status: string }[];
}
