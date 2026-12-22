/**
 * What the coach says in set words, without a model: at once, always the same,
 * and safe. This file has what every such exchange shares; the exchanges
 * themselves are beside it, and `../lines.ts` puts them together.
 */
import type { JsonObject } from "@polyth/contracts";
import { cleanAboutText } from "../about.ts";
import { isCoachTimeZone, localDateAt, type LocalDate } from "../home.ts";
import type { CoachMessageKey } from "../i18n/index.ts";
import type { CoachLine, CoachStore } from "../index.ts";
import { message } from "../outreachCopy.ts";

export interface LineContext {
  store: CoachStore;
  /** A catalog id (`resolveCoachLocale`). */
  locale: string;
  now: number;
}

/** One answer: a ready one, or the person's own words. `label` is what stands in the conversation. */
export interface LineAnswer { reply?: string; label: string }

/** What is left to do after the step was written down: send the plan request of this line. */
export interface LineOutcome { planLine?: string }

type LineKey = CoachMessageKey extends infer K ? K extends `coach.line.${infer Rest}` ? Rest : never : never;
export interface LineReply { id: string; label: string; skip?: boolean }

export const OWN_WORDS_MAX = 300;

export const invalid = (text: string): Error => Object.assign(new Error(text), { code: "invalid-input" });

export const words = (ctx: Pick<LineContext, "locale">, key: LineKey, values?: Record<string, string | number>): string =>
  message(ctx.locale, `coach.line.${key}`, values);

/** `["move", "goal.move"]`, and `true` for the way past the question. */
export const replies = (ctx: LineContext, ...list: Array<readonly [string, LineKey, true?]>): LineReply[] =>
  list.map(([id, key, skip]) => ({ id, label: words(ctx, key), ...(skip ? { skip: true } : {}) }));

/** A sentence that asks for nothing, or for words that go to the model. */
export const tell = (ctx: LineContext, step: string, text: string, data?: JsonObject): CoachLine =>
  ctx.store.sayLine({ side: "them", step, text, ...(data ? { data } : {}) });

/** A question that waits. `own`: the person's own words are an answer too. */
export const question = (
  ctx: LineContext, step: string, text: string, answers: LineReply[],
  input: { own?: boolean; data?: JsonObject; clientId?: string } = {},
): CoachLine => ctx.store.sayLine({
  side: "them", step, text, open: true, ...(input.clientId ? { clientId: input.clientId } : {}),
  data: { ...input.data, replies: answers as unknown as JsonObject[], ...(input.own ? { own: true } : {}) },
});

export const zoneOf = (store: CoachStore): string => {
  const zone = store.profile().timeZone;
  return isCoachTimeZone(zone) ? zone : "UTC";
};
export const todayOf = (ctx: LineContext): LocalDate => localDateAt(ctx.now, zoneOf(ctx.store));

/** Said on the day that is now; what was said earlier stands among the past, where nothing can be pressed. */
export const saidToday = (ctx: Pick<LineContext, "store" | "now">, line: CoachLine): boolean =>
  localDateAt(line.createdAt, zoneOf(ctx.store)).key === localDateAt(ctx.now, zoneOf(ctx.store)).key;

export const repliesOf = (line: CoachLine): LineReply[] => (Array.isArray(line.data.replies) ? line.data.replies as unknown as LineReply[] : []);

/** One of the ready answers, also when it was typed; else the person's own words, where they are an answer. */
export function readAnswer(line: CoachLine, input: { reply?: unknown; text?: unknown }): LineAnswer {
  const ready = repliesOf(line);
  if (input.reply !== undefined) {
    const chosen = ready.find(({ id }) => id === input.reply);
    if (!chosen) throw invalid("reply is not one of the answers to this line");
    return { reply: chosen.id, label: chosen.label };
  }
  if (line.data.own !== true) throw invalid("this line takes one of its answers");
  const text = cleanAboutText(input.text, "text", OWN_WORDS_MAX);
  const same = ready.find(({ label }) => label.toLowerCase() === text.toLowerCase().replace(/[.!]+$/, ""));
  return same ? { reply: same.id, label: text } : { label: text };
}
