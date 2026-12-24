import { createCoachTransport, type CoachTransport } from "./scopedTransport.ts";
import { createCoachAboutApi, type CoachAboutApi } from "./aboutApi.ts";
import { createCoachTalkApi, type CoachTalkApi } from "./talkApi.ts";
import type {
  CoachApi, CoachCalendarDayDto, CoachGoalMeasureDto, CoachMeasureEntryDto, CoachPlanStartDto, CoachCommitmentDto, CoachConversationsDto, CoachGoalDto,
  CoachProposalDto, CoachRoutineDto, CoachRoutinePatch,
} from "./api.ts";

export type { CoachSessionOptions, CoachSessionReply } from "./api.ts";

/** Extends the existing transport; no duplicate state, polling or chat engine. */
export interface CoachJourneyApi extends CoachApi {
  goals(status?: CoachGoalDto["status"]): Promise<CoachGoalDto[]>;
  createGoal(input: { title: string; desiredOutcome?: string }): Promise<CoachGoalDto>;
  updateGoal(
    id: string,
    patch: Partial<Pick<CoachGoalDto, "title" | "desiredOutcome" | "why" | "status">> & {
      /** `null` removes the measure. */
      measure?: Pick<CoachGoalMeasureDto, "label" | "unit" | "baseline" | "target"> | null;
    },
  ): Promise<CoachGoalDto>;
  startPlan(proposalIds: string[]): Promise<CoachPlanStartDto>;
  logMeasure(goalId: string, value: number, note?: string): Promise<{ goal: CoachGoalDto; entry: CoachMeasureEntryDto }>;
  measureEntries(goalId: string, limit?: number): Promise<CoachMeasureEntryDto[]>;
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
  updateRoutine(id: string, patch: CoachRoutinePatch): Promise<CoachRoutineDto>;
  proposals(): Promise<CoachProposalDto[]>;
  /** What the coach knows about the person. */
  about: CoachAboutApi;
  /** What the coach says in set words. */
  talk: CoachTalkApi;
}

export function createCoachJourneyApi(
  base: CoachApi,
  projectId: string,
  api: CoachTransport = createCoachTransport(projectId),
): CoachJourneyApi {
  const goalPath = (id: string) => `/api/personal-coach/goals/${encodeURIComponent(id)}`;
  return {
    ...base,
    goals: async (status) => (await api.get<{ goals: CoachGoalDto[] }>(
      `/api/personal-coach/goals${status ? `?status=${encodeURIComponent(status)}` : ""}`,
    )).goals,
    createGoal: (input) => api.post<CoachGoalDto>("/api/personal-coach/goals", input),
    updateGoal: (id, patch) => api.patch<CoachGoalDto>(goalPath(id), patch),
    startPlan: (proposalIds) => api.post<CoachPlanStartDto>("/api/personal-coach/plan/start", { proposalIds }),
    logMeasure: (goalId, value, note) => api.post<{ goal: CoachGoalDto; entry: CoachMeasureEntryDto }>(
      `${goalPath(goalId)}/measure`, note ? { value, note } : { value },
    ),
    measureEntries: async (goalId, limit) => (await api.get<{ entries: CoachMeasureEntryDto[] }>(
      `${goalPath(goalId)}/measure${limit ? `?limit=${Math.min(60, limit)}` : ""}`,
    )).entries,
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
    updateRoutine: (id, patch) => api.patch<CoachRoutineDto>(`/api/personal-coach/routines/${encodeURIComponent(id)}`, patch),
    proposals: async () => (await api.get<{ proposals: CoachProposalDto[] }>("/api/personal-coach/proposals?status=pending")).proposals,
    about: createCoachAboutApi(api),
    talk: createCoachTalkApi(api),
  };
}
