// What the coach knows about the person, over the wire (`src/aboutRoutes.ts`).
import type { CoachTransport } from "./scopedTransport.ts";

export type CoachAboutTopic =
  | "conditions" | "injuries" | "limits" | "medicines" | "allergies" | "sleep" | "food"
  | "energy" | "routine" | "mind" | "experience" | "resources";

export interface CoachAboutFactDto {
  id: string;
  topic: CoachAboutTopic;
  /** Said to the person: "болить праве коліно". */
  text: string;
  /** What to do differently because of it. */
  avoid?: string;
  /** Since when, in the person's words; only if they told it. */
  since?: string;
  /** `asked`: respected, but the person has not said yet that it may be kept. */
  state: "now" | "past" | "asked";
  source: "talk" | "start" | "person";
  sessionId?: string;
  createdAt: number;
  updatedAt: number;
}

/** open: not talked about; known: has facts; nothing: "nothing of the kind"; never: do not ask. */
export type CoachAboutTopicState = "open" | "known" | "nothing" | "never";

export interface CoachAboutTopicDto {
  topic: CoachAboutTopic;
  /** Bounds every plan: an illness, an injury, a limit, a medicine, an allergy. */
  guard: boolean;
  state: CoachAboutTopicState;
  facts: CoachAboutFactDto[];
  askedAt?: number;
}

export interface CoachAboutDto {
  topics: CoachAboutTopicDto[];
  /** Ask before an illness, a medicine or a mood is kept, or keep it at once. */
  keepSensitive: "ask" | "always";
}

export type CoachAboutPatch = Partial<Pick<CoachAboutFactDto, "text" | "avoid" | "since">> & { state?: "now" | "past" };

export interface CoachAboutApi {
  read(): Promise<CoachAboutDto>;
  /** Written by the person's own hand. */
  add(input: { topic: CoachAboutTopic; text: string; avoid?: string; since?: string }): Promise<CoachAboutFactDto>;
  edit(id: string, patch: CoachAboutPatch): Promise<CoachAboutFactDto>;
  /** The coach stops using it; what was said in the conversation stays there. */
  forget(id: string): Promise<void>;
  /** Undo a forgetting: the fact returns as it was, with its own day. */
  restore(fact: CoachAboutFactDto): Promise<CoachAboutFactDto>;
  /** The answer to "may I keep this?"; `always` also ends the asking. */
  answer(id: string, input: { keep: boolean; always?: boolean }): Promise<unknown>;
  setTopic(topic: CoachAboutTopic, state: "open" | "nothing" | "never"): Promise<unknown>;
  /** Close the question the coach asked with `coach_ask_about`. */
  closeAsk(id: string, state: "answered" | "passed" | "never"): Promise<unknown>;
  choose(keepSensitive: CoachAboutDto["keepSensitive"]): Promise<unknown>;
}

export function createCoachAboutApi(api: CoachTransport): CoachAboutApi {
  const base = "/api/personal-coach/about";
  const one = (id: string): string => `${base}/${encodeURIComponent(id)}`;
  return {
    read: () => api.get<CoachAboutDto>(base),
    add: (input) => api.post<CoachAboutFactDto>(base, { ...input, source: "person" }),
    edit: (id, patch) => api.patch<CoachAboutFactDto>(one(id), patch),
    restore: (fact) => api.post<CoachAboutFactDto>(`${base}/restore`, fact),
    forget: async (id) => { await api.delete<unknown>(one(id)); },
    answer: (id, input) => api.post<unknown>(`${one(id)}/answer`, input),
    setTopic: (topic, state) => api.put<unknown>(`${base}/topics/${topic}`, { state }),
    closeAsk: (id, state) => api.post<unknown>(`${base}/asks/${encodeURIComponent(id)}`, { state }),
    choose: (keepSensitive) => api.put<unknown>(`${base}/choice`, { keepSensitive }),
  };
}
