// The words a question is about. An agent writes its proposal and then asks
// about it, so the last text before a question reads like an answer, right
// above the card; the call that asks is the card itself, not a step between
// the two. Pure display rules over projected rows.
import type { RenderMessage, ToolMsg } from "./reduce/types.ts";
import type { ActivityGroup, ActivityItem } from "./utils.ts";

/** Each harness's own tool for asking the person. */
const QUESTION_TOOLS = new Set(["askuserquestion", "question", "ask_question", "ask_user_question"]);
const isQuestionCall = (tool: ToolMsg): boolean => QUESTION_TOOLS.has(tool.tool.toLowerCase());

/** The messages without the calls whose question has a row of its own. Most
 *  runtimes ask under the call's id; the others ask right after it. */
export function withoutQuestionCalls(messages: RenderMessage[]): RenderMessage[] {
  const asked = new Set<string>();
  const covered = new Set<RenderMessage>();
  messages.forEach((message, at) => {
    // A parent's mirror of a child's question has no call here.
    if (message.kind !== "question" || message.sourceSessionId !== undefined) return;
    asked.add(message.requestId);
    for (let index = at - 1; index >= 0; index -= 1) {
      const before = messages[index]!;
      if (before.kind === "user" || before.kind === "question") break;
      if (before.kind === "tool" && isQuestionCall(before)) { covered.add(before); break; }
    }
  });
  if (asked.size === 0) return messages;
  return messages.filter((message) => message.kind !== "tool"
    || !(covered.has(message) || (isQuestionCall(message) && asked.has(message.callId))));
}

/** Ids of the texts that are read in full because the person is asked about
 *  them: the last one before each question, with no other work done since, or
 *  the only one of the turn so far. `waiting`: an approval, plan or key request
 *  is open at the end, and the call it holds has done nothing yet. */
export function textsBeforeAsk(rows: ReadonlyArray<RenderMessage | ActivityGroup>, waiting = false): ReadonlySet<string> {
  const full = new Set<string>();
  let last: string | null = null;
  let texts = 0;
  let worked = false;
  let asking = false;
  let held = false;
  const reset = () => { last = null; texts = 0; worked = asking = held = false; };
  const keep = () => { if (last !== null && (!worked || texts === 1)) full.add(last); };
  const step = (item: ActivityItem) => {
    if (item.kind === "assistant") return;
    const open = item.kind === "tool" && (item.status === "pending" || item.status === "running");
    if (open && isQuestionCall(item)) asking = true;
    else if (open) held = true;
    else worked = true;
  };
  for (const row of rows) {
    if (row.kind === "question") {
      if (row.sourceSessionId !== undefined) continue;
      if (held) worked = true;
      keep();
      reset();
    } else if (row.kind === "user" || row.kind === "github-conflict" || (row.kind === "tool" && row.composerShell)) {
      reset();
    } else if (row.kind === "assistant") {
      if (row.text.trim() === "") continue;
      last = row.id;
      texts += 1;
      worked = asking = held = false;
    } else if (row.kind === "activity") {
      row.items.forEach(step);
    } else if (row.kind === "tool" || row.kind === "task") {
      step(row);
    }
  }
  // The call that asks streams in before its card does, and must not quiet the
  // text for that moment.
  if (waiting || asking) {
    if (held && !waiting) worked = true;
    keep();
  }
  return full;
}
