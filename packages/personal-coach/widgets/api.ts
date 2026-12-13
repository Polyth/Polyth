import { createCoachTransport, type CoachTransport } from "./scopedTransport.ts";

export interface CoachProfileDto {
  tone: "supportive" | "balanced" | "direct";
  initiative: "reactive" | "balanced" | "proactive";
  timeZone: string;
  challengeAssumptions: boolean;
  onboardingState: "new" | "started" | "complete";
  updatedAt: number;
  onboardingCompletedAt?: number;
}

interface CoachSettingsDto {
  revision: number;
  profile: CoachProfileDto;
}

export type CoachSettingsPatch = Partial<Pick<
  CoachProfileDto,
  "tone" | "initiative" | "timeZone" | "challengeAssumptions"
>>;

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
  quietHours: { startMinute: number; endMinute: number } | null;
}

export interface CoachRemindersDto {
  available: boolean;
  settings?: CoachReminderSettingsDto;
  prefs?: CoachReminderPrefsDto;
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
  /** At most one; `at` is an ISO instant. */
  reminder?: { at: string; state: "pending" | "delivered" | "missed" } | null;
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
}

interface CoachCheckInDto {
  id: string;
  energy: number;
  focus: number;
  note?: string;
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
  type: "goal" | "commitment" | "routine" | "plan-change";
  payload: Record<string, unknown>;
  reason?: string;
  status: "pending" | "accepted" | "rejected" | "expired";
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
}

/**
 * Today, attention and upcoming are separate concepts on the wire, so no
 * component has to guess whether an action belongs to the day it is rendering.
 */
export interface CoachHomeDto {
  /** The Coach project's current name, for the page heading. */
  projectName?: string;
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
  };
  /** Titles of the goals the projection references. */
  goalTitles?: Record<string, string>;
  /** Whether the person chose calendars to plan around. */
  calendar?: { enabled: boolean };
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
  insight?: CoachInsightDto;
  suggestionCount: number;
  reviewDue: boolean;
}

export interface CoachSessionOptions {
  resume?: boolean;
  /** The day's conversation (CONTRACT §6). */
  day?: boolean;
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

export interface CoachApi {
  home(): Promise<CoachHomeDto>;
  settings(): Promise<CoachSettingsDto>;
  updateSettings(patch: CoachSettingsPatch): Promise<CoachProfileDto>;
  resetState(): Promise<CoachResetDto>;
  reminders(): Promise<CoachRemindersDto>;
  updateReminders(patch: CoachReminderPatch): Promise<CoachRemindersDto>;
  updateReminderPrefs(patch: CoachReminderPrefsPatch): Promise<CoachRemindersDto>;
  calendars(): Promise<CoachCalendarsDto>;
  selectCalendars(selected: Array<{ sourceId: string; accountId: string }>): Promise<CoachCalendarsDto>;
  completeCommitment(id: string): Promise<CoachCommitmentDto>;
  skipCommitment(id: string, reason?: string): Promise<CoachCommitmentDto>;
  recordCheckIn(input: { energy: number; focus: number; note?: string }): Promise<CoachCheckInDto>;
  createSession(title?: string, options?: CoachSessionOptions): Promise<CoachSessionReply>;
  insight(id: string): Promise<CoachInsightDto>;
  setInsightStatus(id: string, action: "accept" | "reject" | "forget"): Promise<CoachInsightDto>;
  proposal(id: string): Promise<CoachProposalDto>;
  acceptProposal(id: string): Promise<CoachProposalDecisionDto>;
  rejectProposal(id: string): Promise<CoachProposalDecisionDto>;
  resolveRoutineDay(id: string, action: "done" | "skip" | "reopen", reason?: string): Promise<unknown>;
}

/** The API of ONE Coach project: every call carries its `projectId`. */
export function createCoachApi(projectId: string, api: CoachTransport = createCoachTransport(projectId)): CoachApi {
  const insightPath = (id: string) => `/api/personal-coach/insights/${encodeURIComponent(id)}`;
  const proposalPath = (id: string) => `/api/personal-coach/proposals/${encodeURIComponent(id)}`;
  return {
    home: () => api.get<CoachHomeDto>("/api/personal-coach/home"),
    settings: () => api.get<CoachSettingsDto>("/api/personal-coach/settings"),
    updateSettings: (patch) => api.put<CoachProfileDto>("/api/personal-coach/settings", patch),
    resetState: () => api.post<CoachResetDto>("/api/personal-coach/reset", {}),
    reminders: () => api.get<CoachRemindersDto>("/api/personal-coach/reminders"),
    updateReminders: (patch) => api.put<CoachRemindersDto>("/api/personal-coach/reminders", patch),
    updateReminderPrefs: (patch) => api.put<CoachRemindersDto>("/api/personal-coach/reminders/prefs", patch),
    calendars: () => api.get<CoachCalendarsDto>("/api/personal-coach/calendars"),
    selectCalendars: (selected) => api.put<CoachCalendarsDto>("/api/personal-coach/calendars", { selected }),
    completeCommitment: (id) => api.post<CoachCommitmentDto>(
      `/api/personal-coach/commitments/${encodeURIComponent(id)}/complete`,
      {},
    ),
    skipCommitment: (id, reason) => api.post<CoachCommitmentDto>(
      `/api/personal-coach/commitments/${encodeURIComponent(id)}/skip`,
      reason ? { reason } : {},
    ),
    recordCheckIn: (input) => api.post<CoachCheckInDto>("/api/personal-coach/checkins", input),
    createSession: (title, options) => api.post<CoachSessionReply>(
      "/api/personal-coach/session",
      { ...(title ? { title } : {}), ...options },
    ),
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
  };
}
