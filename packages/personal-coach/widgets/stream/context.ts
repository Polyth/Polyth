// What the coach's entries may ask of its page. The words, the time and the
// composer come from the canvas (`useStanding`); this is the coach's own side.
import { createContext, useContext } from "react";
import type { CoachHomeDto, CoachProposalDto } from "../api.ts";
import type { CoachClient } from "../client.ts";
import type { FeedRow } from "../dayFeed.ts";
import type { CoachJourneyApi } from "../journeyApi.ts";
import type { CoachLineSaidDto } from "../talkApi.ts";
import type { CoachUi } from "../parts.tsx";
import type { RunState } from "../runModel.ts";
import type { CoachAboutFactDto } from "../aboutApi.ts";
import type { DayOffer, DayPart, FactFate, KeptFacts } from "./today.ts";
import type { StandingEntryDto } from "@polyth/contracts/standing";

export interface CoachDay {
  /** Epoch ms and the coach's own zone: a travelling phone keeps the coach's day. */
  now: number;
  timeZone: string;
  today: string;
  home: CoachHomeDto | undefined;
  /** The day could not be read; what was said is here all the same. */
  failed: boolean;
  offer: DayOffer | null;
  /** The item a notice leads to, new each time: the part that holds it opens. */
  sought: { id: string } | null;
  parts: readonly DayPart[];
  /** Suggestions from other days that still wait. */
  proposals: readonly CoachProposalDto[];
  saved: RunState | null;
  /** A finished practice that was not written down. */
  unrecorded: boolean;
  /** One sentence about what did not work, beside what it was about. */
  notice: { about: string; text: string } | null;
}

export interface CoachStreamValue {
  api: CoachJourneyApi;
  client: CoachClient;
  ui: CoachUi;
  day: CoachDay;
  facts: KeptFacts;
  /** Keep this entry in its place, whatever became of its fact. */
  keep(entry: StandingEntryDto, fate?: { id: string; how: FactFate | null; was?: CoachAboutFactDto | undefined }): void;
  tell(about: string, text: string): void;
  start(row: FeedRow, mode: "full" | "easy"): void;
  resume(): void;
  /** It ends where it was left, and counts. */
  enough(): void;
  /** Done without the steps: written down as it is. */
  done(row: FeedRow): void;
  /** Tick a row, or take the tick back. */
  toggle(row: FeedRow): void;
  recordAgain(): void;
  decline(row: FeedRow, reason?: string): void;
  bringBack(row: FeedRow): void;
  hurts(row: FeedRow): void;
  release(itemId: string): void;
  openIntent(intent: string): void;
  /** Bring the reader to a line the coach has just said. */
  toLine(said: Promise<CoachLineSaidDto>): void;
  /** Read again what this entry's day holds, and the day beside it. */
  written(at?: number): Promise<void>;
  /** The conversation went on in this chat. */
  follow(sessionId: string): void;
  openGoal(): void;
}

const CoachStream = createContext<CoachStreamValue | null>(null);
export const CoachStreamProvider = CoachStream.Provider;
export function useCoachStream(): CoachStreamValue {
  const value = useContext(CoachStream);
  if (!value) throw new Error("useCoachStream is for entries of the coach's conversation");
  return value;
}
