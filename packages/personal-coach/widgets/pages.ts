// What the coach's page and the screens beside its conversation ask of each other.
import type { StandingTarget } from "@polyth/standing-chat/widgets";
import type { CoachAboutTopic } from "./aboutApi.ts";
import type { CoachUi, CoachUiProps } from "./parts.tsx";
import type { RunOutcome, RunPlan, RunState } from "./runModel.ts";

/** Path and About me: another page of the same coach. */
export interface CoachPageProps extends CoachUiProps {
  /** To that place of the conversation; the way back leads to this page. */
  open(target: StandingTarget): void;
  /** The coach asks about this topic, in the conversation. */
  ask(topic: CoachAboutTopic): void;
  /** «Уже краще»: the coach asks once more, in the conversation, before a held practice goes on. */
  release(itemId: string): void;
  /** Hand the word to the person in the conversation's own field. */
  write(draft: { text?: string; hint?: string }): void;
  /** Something the conversation shows was changed here: it is read again. */
  changed(): void;
}

/** A practice under way: the one thing that covers the page. */
export interface PracticeRunProps {
  ui: CoachUi;
  projectId: string;
  plan: RunPlan;
  start: RunState;
  /** Put aside until later today; `null` when nothing was done yet and nothing is kept. */
  onLeave(state: RunState | null): void;
  /** The last step is done. Writing it down is the page's. */
  onFinish(state: RunState, outcome: RunOutcome): void;
  /** «Болить»: the run is stopped and kept, the coach asks in the conversation. */
  onHurts(state: RunState): void;
}

/** One goal's results over real days. The same drawing in the conversation and on the Path. */
export interface MeasureChartProps {
  /** Oldest first. */
  points: ReadonlyArray<{ day: string; value: number }>;
  unit?: string;
  /** The goal, as a level. */
  target?: number;
  /** Where the axis ends when that is after the last result. */
  until?: string;
  /** Where this pace leads, dotted. */
  ahead?: { day: string; value: number };
  /** The whole of it in words, for a screen reader. */
  summary: string;
  /** To that day of the conversation; without it the points only tell their value. */
  onDay?(day: string): void;
}

/** Writing down a result by hand. */
export interface MeasureLogProps {
  goal: { id: string; title: string; measure: { label: string; unit?: string; baseline: number; target: number; current?: number } };
  /** Rejects when it was not written down. */
  onSave(value: number): Promise<unknown>;
  onCancel(): void;
}
