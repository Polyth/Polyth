// What the chat of a matter says on its page: the last talk and its steps, in
// words. Pure but for the names of the steps.
import { executionPathParts, executionPresentation } from "../../../../apps/web/src/execution.ts";
import type { RenderModel } from "../../../../apps/web/src/reduce.ts";
import { answerText, normalizeQuestions, type AnswerMap } from "../../../../apps/web/src/questionSerializers.ts";

type Message = RenderModel["messages"][number];
export interface MatterWords { id: string; who: "you" | "them"; text: string; at: number }

const squeeze = (text: string): string => text.replace(/[\s*_#>`]+/g, " ").trim();
/** The words it was begun with, however its owner wrapped them. */
const isBeginning = (text: string, asked: string | undefined): boolean => !!asked && squeeze(text).includes(squeeze(asked).slice(0, 60));

export interface MatterTalk {
  /** What was said after the words it began with. */
  words: readonly MatterWords[];
  /** Its last whole answer: the result of a matter that declared none. */
  answer: MatterWords | null;
}

export function matterTalk(messages: readonly Message[], asked: string | undefined): MatterTalk {
  const words: MatterWords[] = [];
  let begun = false;
  let answer: MatterWords | null = null;
  /** Of one turn only the last words are its answer; the others are its way
   *  there. A question leaves the words it is about above it. */
  const say = (one: MatterWords): void => {
    if (one.who === "them" && words.at(-1)?.who === "them" && !one.id.endsWith(":asked")) words.pop();
    words.push(one);
    if (one.who === "them") answer = one;
  };
  for (const message of messages) {
    if ("undone" in message && message.undone) continue;
    if (message.kind === "user") {
      if (!begun && !words.length && (isBeginning(message.text, asked) || message.eventSeq <= 8)) { begun = true; continue; }
      if (message.text.trim()) say({ id: message.id, who: "you", text: message.text, at: message.time });
    } else if (message.kind === "assistant") {
      if (message.finalized && message.text.trim() && !message.providerNotice) say({ id: message.id, who: "them", text: message.text, at: message.time });
    } else if (message.kind === "question" && message.status === "answered") {
      const items = normalizeQuestions(message.questions);
      const said = items.map((item) => answerText(item, (message.answers as AnswerMap | undefined)?.[item.id])).filter(Boolean).join(", ");
      say({ id: `${message.id}:asked`, who: "them", text: items.map(({ prompt }) => prompt).join("\n"), at: message.time });
      // The question itself is no answer to anything.
      if (said) say({ id: message.id, who: "you", text: said, at: message.answeredAt ?? message.time });
    }
  }
  const last = answer as MatterWords | null;
  return { words, answer: last && !last.id.endsWith(":asked") ? last : words.findLast(({ who, id }) => who === "them" && !id.endsWith(":asked")) ?? null };
}

export interface MatterStep { id: string; words: string; failed: boolean }

/** Its steps one under another; the same one many times in a row is one line. */
export function matterSteps(messages: readonly Message[], projectRoot: string | null): readonly MatterStep[] {
  const steps: Array<MatterStep & { label: string; times: number }> = [];
  for (const message of messages) {
    // What it says about itself is on the page already.
    if (message.kind !== "tool" || /matter[-_](say|result|start)/.test(message.tool) || /matter_(say|result|start)/.test(String(message.input.name ?? message.input.tool ?? ""))) continue;
    const { label, path, preview, kind } = executionPresentation(message);
    const about = path ? executionPathParts(path, projectRoot).filename : /search|web|fetch|read/i.test(kind) ? preview?.split("\n")[0]?.slice(0, 80) : undefined;
    const before = steps.at(-1);
    const failed = message.status === "error";
    if (before && before.label === label && before.failed === failed && !about) { before.times += 1; before.words = `${label}\u00a0×${before.times}`; continue; }
    steps.push({ id: message.id, label, times: 1, failed, words: about ? `${label}: ${about}` : label });
  }
  return steps;
}
