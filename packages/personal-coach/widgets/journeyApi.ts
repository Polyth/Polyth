import { createCoachTransport, type CoachTransport } from "./scopedTransport.ts";
import type {
  CoachApi, CoachCalendarDayDto, CoachCommitmentDto, CoachConversationsDto, CoachGoalDto, CoachProfileDto,
  CoachProposalDto, CoachRoutineDto,
} from "./api.ts";

export type { CoachSessionOptions, CoachSessionReply } from "./api.ts";

export interface CoachSetupPreferences {
  confirm: true;
  timeZone: string;
  tone: CoachProfileDto["tone"];
  initiative: CoachProfileDto["initiative"];
  challengeAssumptions: boolean;
  dailyCheckIn: boolean;
  dailyMinuteOfDay: number;
  weeklyReview: boolean;
  weeklyDay: number;
  weeklyMinuteOfDay: number;
}

/** Extends the existing transport; no duplicate state, polling or chat engine. */
export interface CoachJourneyApi extends CoachApi {
  finishSetup(input: CoachSetupPreferences): Promise<CoachProfileDto>;
  goals(status?: CoachGoalDto["status"]): Promise<CoachGoalDto[]>;
  createGoal(input: { title: string; desiredOutcome?: string }): Promise<CoachGoalDto>;
  updateGoal(id: string, patch: Partial<Pick<CoachGoalDto, "title" | "desiredOutcome" | "why" | "status">>): Promise<CoachGoalDto>;
  setPrimaryGoal(id: string): Promise<CoachGoalDto>;
  clearPrimaryGoal(): Promise<unknown>;
  commitments(goalId?: string): Promise<CoachCommitmentDto[]>;
  /**
   * `plannedFor` is optional on purpose. A next action toward a goal is not the
   * same thing as a commitment for today, and the UI must be able to express
   * "unscheduled" instead of silently stamping the current time.
   */
  createCommitment(input: { title: string; goalId?: string; plannedFor?: number }): Promise<CoachCommitmentDto>;
  /** `dueAt` gives the task (or, with `null`, takes from it) a time on the new day. */
  rescheduleCommitment(id: string, plannedFor: number, dueAt?: number | null): Promise<CoachCommitmentDto>;
  /** Undo of a tick; `reminderAt` (ISO) sets the previous reminder again. */
  reopenCommitment(id: string, reminderAt?: string | null): Promise<CoachCommitmentDto>;
  editCommitment(id: string, patch: { title?: string; dueAt?: number | null; plannedFor?: number }): Promise<CoachCommitmentDto>;
  /** `at` is an ISO instant, or `null` to clear. */
  setReminder(id: string, at: string | null): Promise<CoachCommitmentDto>;
  conversations(): Promise<CoachConversationsDto>;
  calendarEvents(day?: string): Promise<CoachCalendarDayDto>;
  routines(): Promise<CoachRoutineDto[]>;
  proposals(): Promise<CoachProposalDto[]>;
}

export function createCoachJourneyApi(
  base: CoachApi,
  projectId: string,
  api: CoachTransport = createCoachTransport(projectId),
): CoachJourneyApi {
  const goalPath = (id: string) => `/api/personal-coach/goals/${encodeURIComponent(id)}`;
  return {
    ...base,
    finishSetup: (input) => api.post<CoachProfileDto>("/api/personal-coach/setup", input),
    goals: async (status) => (await api.get<{ goals: CoachGoalDto[] }>(
      `/api/personal-coach/goals${status ? `?status=${encodeURIComponent(status)}` : ""}`,
    )).goals,
    createGoal: (input) => api.post<CoachGoalDto>("/api/personal-coach/goals", input),
    updateGoal: (id, patch) => api.patch<CoachGoalDto>(goalPath(id), patch),
    setPrimaryGoal: (id) => api.post<CoachGoalDto>(`${goalPath(id)}/primary`, {}),
    clearPrimaryGoal: () => api.delete<unknown>("/api/personal-coach/goals/primary"),
    commitments: async (goalId) => (await api.get<{ commitments: CoachCommitmentDto[] }>(
      `/api/personal-coach/commitments?status=open&limit=100${goalId ? `&goalId=${encodeURIComponent(goalId)}` : ""}`,
    )).commitments,
    createCommitment: (input) => api.post<CoachCommitmentDto>("/api/personal-coach/commitments", input),
    rescheduleCommitment: (id, plannedFor, dueAt) => api.post<CoachCommitmentDto>(
      `/api/personal-coach/commitments/${encodeURIComponent(id)}/reschedule`,
      dueAt === undefined ? { plannedFor } : { plannedFor, dueAt },
    ),
    reopenCommitment: (id, reminderAt) => api.post<CoachCommitmentDto>(
      `/api/personal-coach/commitments/${encodeURIComponent(id)}/reopen`,
      reminderAt ? { reminderAt } : {},
    ),
    editCommitment: (id, patch) => api.patch<CoachCommitmentDto>(
      `/api/personal-coach/commitments/${encodeURIComponent(id)}`, patch,
    ),
    setReminder: (id, at) => api.put<CoachCommitmentDto>(
      `/api/personal-coach/commitments/${encodeURIComponent(id)}/reminder`, { at },
    ),
    conversations: () => api.get<CoachConversationsDto>("/api/personal-coach/conversations"),
    calendarEvents: (day) => api.get<CoachCalendarDayDto>(
      `/api/personal-coach/calendar-events${day ? `?day=${encodeURIComponent(day)}` : ""}`,
    ),
    routines: async () => (await api.get<{ routines: CoachRoutineDto[] }>(
      "/api/personal-coach/routines?status=active",
    )).routines,
    proposals: async () => (await api.get<{ proposals: CoachProposalDto[] }>("/api/personal-coach/proposals?status=pending")).proposals,
  };
}
