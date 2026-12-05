import { tr } from "../../../apps/web/src/i18n/index.ts";
import type { TeamTaskStage } from "../src/model.ts";
import type { TaskPersonChoice } from "./logic.ts";

const STAGE_KEYS = {
  brief: "teamtasks.stage.brief",
  plan: "teamtasks.stage.plan",
  build: "teamtasks.stage.build",
  review: "teamtasks.stage.review",
  release: "teamtasks.stage.release",
  done: "teamtasks.stage.done",
} as const satisfies Record<TeamTaskStage, string>;

export const stageLabel = (stage: TeamTaskStage): string => tr(STAGE_KEYS[stage]);

/** How a reader is told who someone is: themself, the name the conversation's
 *  people list gives, else "Someone". Never a raw id. */
export function personLabel(userId: string, me: string | undefined, people: readonly TaskPersonChoice[]): string {
  if (userId === me) return tr("teamtasks.you");
  return people.find((person) => person.userId === userId)?.name?.trim() || tr("teamtasks.someone");
}
