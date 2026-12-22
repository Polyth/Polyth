// Everything the coach's conversation can hold, and how each stands in it.
import type { StandingKinds } from "@polyth/standing-chat/widgets";
import { t } from "../strings.ts";
import { CheckIn, Fact, Milestone, Practice, Proposal, Task, Tasks } from "./records.tsx";
import { Ask, Moment, Said } from "./said.tsx";
import { Cheer, Measure, Week } from "./special.tsx";
import { Agenda, Offer } from "./day.tsx";

/** Made with the page: its names are in the reader's language. */
export const coachKinds = (): StandingKinds => ({
  them: { view: Said },
  moment: { view: Moment, name: t("coach.stream.kind.moment"), stands: "turn" },
  offer: { view: Offer, stands: "turn", ownTime: true, quiet: true },
  agenda: { view: Agenda, stands: "turn", ownTime: true, quiet: true },
  practice: { view: Practice, name: t("coach.stream.kind.practice"), stands: "turn", ownTime: true },
  task: { view: Task, gathered: Tasks, gathers: true, name: t("coach.stream.kind.task"), quiet: true },
  measure: { view: Measure, name: t("coach.stream.kind.measure") },
  milestone: { view: Milestone, name: t("coach.stream.kind.milestone") },
  checkin: { view: CheckIn, name: t("coach.stream.kind.checkin"), quiet: true },
  week: { view: Week, name: t("coach.stream.kind.week"), stands: "apart" },
  proposal: { view: Proposal, name: t("coach.stream.kind.proposal"), stands: "turn" },
  fact: { view: Fact, name: t("coach.stream.kind.fact") },
  ask: { view: Ask, name: t("coach.stream.kind.ask") },
  cheer: { view: Cheer, name: t("coach.stream.kind.cheer"), stands: "apart" },
});

export const coachHistory = () => ({
  chips: [
    { id: "cheer", label: t("coach.stream.chip.words"), kinds: ["cheer"] },
    { id: "week", label: t("coach.stream.chip.weeks"), kinds: ["week"] },
    { id: "measure", label: t("coach.stream.chip.charts"), kinds: ["measure"] },
    { id: "moment", label: t("coach.stream.chip.reminders"), kinds: ["moment"] },
    { id: "fact", label: t("coach.view.about"), kinds: ["fact", "ask"] },
  ],
  worth: ["week", "cheer", "milestone"],
});
