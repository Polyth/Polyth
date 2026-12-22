// What the coach says in set words, without a model: getting to know one
// another, what to do when it hurts, a question about one topic. The server
// keeps the lines (`src/lines.ts`); in the stream they are ordinary words of
// both sides, and the one that waits for an answer carries `CoachLineData`.
import type { CoachAboutTopic } from "./aboutApi.ts";
import type { CoachTransport } from "./scopedTransport.ts";
import { currentLocale } from "./strings.ts";

export interface CoachLineReply {
  id: string;
  label: string;
  /** The way past the question: the quiet last one. */
  skip?: boolean;
}

/** `entry.data` of a `them` entry said in set words. */
export interface CoachLineData {
  line: string;
  /** What it is about: `goal`, `health`, `plan`, `hurts`... */
  step?: string;
  /** Asked by itself on the day to look again: the day stands under it. */
  review?: boolean;
  /** The person's own words answer it as well (`answersLine`). Only while it is open. */
  own?: boolean;
  /** Present while the question is open. */
  replies?: CoachLineReply[];
}

/** The last line said, to bring the reader to it. */
export interface CoachLineSaidDto { id: string; day: string }

/** `entry.data` of a `plan` entry: the first plan, offered or started. */
export interface CoachPlanData {
  state: "waiting" | "started";
  goal?: { title: string; targetAt?: number };
  practices: Array<{ title: string; cadence: unknown; minutesOfDay?: number; minutes?: number }>;
  /** Whatever else begins with it. */
  also?: string[];
  proposalIds: string[];
  /** The coach is still putting it together, or changing it: it cannot be agreed to yet. */
  making?: boolean;
  startedAt?: number;
}

/** Longer words than this are not an answer but a talk: they go to the model (`OWN_WORDS_MAX` on the server). */
export const LINE_WORDS_MAX = 300;

/** Whether what was written answers this open line. A question goes to the coach, and the line stays open. */
export function answersLine(data: unknown, text: string): data is CoachLineData {
  const line = data as CoachLineData | null | undefined;
  const words = text.trim();
  return !!line?.line && line.own === true && words.length > 0 && words.length <= LINE_WORDS_MAX && !/[?？؟]$/.test(words);
}

export interface CoachTalkApi {
  /** Begin to get to know one another; once begun it changes nothing. */
  begin(timeZone: string): Promise<CoachLineSaidDto>;
  /** An answer to an open line, a ready one or the person's own words; `clientId` makes them the same ones the page already shows. */
  answer(input: { line: string; clientId: string } & ({ reply: string } | { text: string })): Promise<CoachLineSaidDto>;
  /** Start the first plan as it was shown; the coach then asks when to write. */
  start(proposalIds: readonly string[]): Promise<CoachLineSaidDto>;
  /** It hurts during a practice: the coach asks what happened. */
  hurts(input: { itemKind: "routine" | "commitment"; itemId: string; step?: string }): Promise<CoachLineSaidDto>;
  /** Ask about one topic of what the coach knows. */
  ask(topic: CoachAboutTopic): Promise<CoachLineSaidDto>;
  /** A practice held for health is wanted back: the coach asks once more and then lets it go on. */
  release(itemId: string): Promise<CoachLineSaidDto>;
}

export function createCoachTalkApi(api: CoachTransport): CoachTalkApi {
  const say = (what: string, body: Record<string, unknown> = {}): Promise<CoachLineSaidDto> =>
    api.post<CoachLineSaidDto>(`/api/personal-coach/talk/${what}`, { ...body, locale: currentLocale() });
  return {
    begin: (timeZone) => say("begin", { timeZone }),
    start: async (proposalIds) => (await api.post<{ line: CoachLineSaidDto }>("/api/personal-coach/plan/start", {
      proposalIds, inTalk: true, locale: currentLocale(),
    })).line,
    answer: (input) => say("answer", { ...input }),
    hurts: (input) => say("hurts", { ...input }),
    ask: (topic) => say("ask", { topic }),
    release: (itemId) => say("release", { itemId }),
  };
}
