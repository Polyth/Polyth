// What came of something an agent had asked for, in the reader's words.
// DOM-free: the conversation and the cards of the planner say the same.
import type { ScheduleRunDto } from "@polyth/session/web-api";
import { tr } from "../../../apps/web/src/i18n/index.ts";

/** Null while it waits, and when the person's own answer, said below it, tells that. */
export function settledWords({ kind, done }: Pick<NonNullable<ScheduleRunDto["needs"]>[number], "kind" | "done">): string | null {
  if (!done) return null;
  if (done.by === "agent") return done.note ? tr("agents.need.settledValue", { what: done.note }) : tr("agents.need.settled");
  if (done.answer === "no") return tr("agents.need.declined");
  return done.answer || kind ? null : tr("agents.need.done");
}
