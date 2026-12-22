/** One question about one topic, asked because the person wants to talk about it. */
import { isAboutGuardTopic, type CoachAboutTopic } from "../about.ts";
import type { CoachLine } from "../index.ts";
import { question, replies, tell, words, type LineAnswer, type LineContext } from "./core.ts";

export function sayTopic(ctx: LineContext, topic: CoachAboutTopic): CoachLine {
  return question(ctx, `ask:${topic}`, words(ctx, `ask.${topic}`), [
    ...(isAboutGuardTopic(topic) ? replies(ctx, ["nothing", "ask.nothing"]) : []),
    ...replies(ctx, ["later", "ask.later"], ["never", "ask.never", true]),
  ], { data: { topic } });
}

export function answerTopic(ctx: LineContext, line: CoachLine, { reply }: LineAnswer): void {
  const topic = line.data.topic as CoachAboutTopic;
  const guard = isAboutGuardTopic(topic);
  // What they told earlier is not undone by one tap.
  const told = ctx.store.aboutTopics().some((view) => view.topic === topic && view.facts.some(({ state }) => state !== "past"));
  if (reply === "nothing" && !told) ctx.store.setAboutTopic(topic, "nothing");
  if (reply === "never") ctx.store.setAboutTopic(topic, "never");
  tell(ctx, "ask-done", words(ctx, reply === "nothing" ? "ask.saidNothing" : reply === "never" ? guard ? "ask.saidNeverGuard" : "ask.saidNever" : "ask.saidLater"));
}
