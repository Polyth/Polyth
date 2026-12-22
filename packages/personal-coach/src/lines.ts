/**
 * The coach's set words: getting to know one another, what to do when it hurts,
 * a practice wanted back, a question about one topic. Each step is one
 * transaction: what the answer changes and the line that follows it. Nothing
 * here calls the model; `talkRoutes.ts` sends what a step asks to be sent.
 */
import type { CoachAboutTopic } from "./about.ts";
import type { CoachLine, CoachStore } from "./index.ts";
import { answerBeginning, begin, sayPlanFailed, sayWhen, type PlanStarted } from "./lines/beginning.ts";
import { readAnswer, type LineContext, type LineOutcome } from "./lines/core.ts";
import { answerHurts, answerRelease, asksAbout, restUnanswered, sayHurts, sayRelease } from "./lines/health.ts";
import { answerTopic, sayTopic } from "./lines/topics.ts";

export type { LineContext, LineReply } from "./lines/core.ts";
export { planStarted, type PlanStarted } from "./lines/beginning.ts";
export { nextReview, openReview, sayReview, waitsForHowNow } from "./lines/health.ts";

/** The line to bring the reader to, and what is left to send. */
export interface LineSaid extends LineOutcome { line: CoachLine | undefined }

const isBeginning = (line: CoachLine): boolean => line.data.own === true;

/** Something else is said now: the open line waits no more. A question of the
 *  beginning stays open while the person asks the coach about it. */
export function leaveOpenLine(store: CoachStore, now: number, input: { also?: "beginning" } = {}): void {
  const line = store.openLine();
  if (!line || (isBeginning(line) && input.also !== "beginning")) return;
  store.inOneStep(() => {
    if (store.closeLine(line.id)) restUnanswered(store, line, now);
  });
}

/** One step: its changes and its words, or neither. */
const step = (ctx: LineContext, change: () => LineOutcome | void): LineSaid => ctx.store.inOneStep(() => {
  const outcome = change() ?? {};
  return { ...outcome, line: ctx.store.lastLine() };
});

export const beginLines = (ctx: LineContext, input: { timeZone?: string; sending: boolean }): LineSaid =>
  step(ctx, () => begin(ctx, input));

export function answerLine(ctx: LineContext, input: { line: string; reply?: unknown; text?: unknown; clientId: string }): LineSaid {
  const { store } = ctx;
  return step(ctx, () => {
    if (store.lineByClientId(input.clientId)) return;
    const line = store.getLine(input.line);
    if (!line || line.side !== "them") throw Object.assign(new Error("line not found"), { code: "not-found" });
    // Another tab was first, or the talk went on.
    if (line.closedAt !== undefined) return;
    const answer = readAnswer(line, input);
    store.closeLine(line.id, { answer: answer.reply ?? "own" });
    store.sayLine({ side: "you", step: `${line.step}-said`, text: answer.label, clientId: input.clientId, ...(answer.reply ? { data: { reply: answer.reply } } : {}) });
    if (line.step === "hurts") return answerHurts(ctx, line, answer);
    if (line.step === "release" || line.step === "release-doctor") return answerRelease(ctx, line, answer);
    if (line.step.startsWith("ask:")) return answerTopic(ctx, line, answer);
    return answerBeginning(ctx, line, answer);
  });
}

/** A new question, unless this very one is open. */
const instead = (ctx: LineContext, same: (line: CoachLine) => boolean, say: () => void): LineSaid => step(ctx, () => {
  const open = ctx.store.openLine();
  if (open && same(open)) return;
  leaveOpenLine(ctx.store, ctx.now, { also: "beginning" });
  say();
});

export function hurtsLine(ctx: LineContext, input: { itemKind: "routine" | "commitment"; itemId: string; step?: string }): LineSaid {
  const item = input.itemKind === "routine" ? ctx.store.getRoutine(input.itemId) : ctx.store.getCommitment(input.itemId);
  if (!item) throw Object.assign(new Error("practice not found"), { code: "not-found" });
  return instead(ctx, (line) => asksAbout(line, ["hurts"], item.id),
    () => sayHurts(ctx, { itemId: item.id, title: item.title, ...(input.step ? { step: input.step } : {}) }));
}

export const releaseLine = (ctx: LineContext, itemId: string): LineSaid =>
  instead(ctx, (line) => asksAbout(line, ["release", "release-doctor"], itemId), () => sayRelease(ctx, itemId));

export const topicLine = (ctx: LineContext, topic: CoachAboutTopic): LineSaid =>
  instead(ctx, (line) => line.step === `ask:${topic}`, () => sayTopic(ctx, topic));

/** The plan request did not go out. */
export const planFailedLine = (ctx: LineContext): LineSaid => step(ctx, () => {
  if (!ctx.store.openLine()) sayPlanFailed(ctx);
});

/** The plan has started: ask when to write. Asked once for one plan. */
export const planStartedLine = (ctx: LineContext, plan: PlanStarted): LineSaid => step(ctx, () => {
  if (ctx.store.lastLine(["when"])) return;
  leaveOpenLine(ctx.store, ctx.now, { also: "beginning" });
  sayWhen(ctx, plan);
});
