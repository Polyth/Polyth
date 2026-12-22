// A standing conversation: one conversation with one counterpart (a coach, an
// agent) for as long as they know each other. Chats come and go underneath; the
// reader sees one stream cut into days. These are the shapes its server helper
// answers with and its canvas reads (`@polyth/standing-chat`).
import type { AttachmentRef, JsonObject } from "./index.ts";

/** Words are `you` (the person) and `them` (the counterpart). Every other kind
 *  is an entry of the counterpart's own: a report, a measure, a summary. */
export type StandingKind = string;

/** One thing in the stream. */
export interface StandingEntryDto {
  /** Stable across reads: the message's id for words, the owner's id for its own entries. */
  id: string;
  kind: StandingKind;
  at: number;
  /** Shown words: plain for `you`, markdown for `them`. */
  text?: string;
  /** What the owner's renderer needs. */
  data?: JsonObject;
  /** The message it is, or was taken from. */
  said?: { sessionId: string; seq?: number };
  /** The browser's id of this submission, so its own echo is not shown twice. */
  clientId?: string;
  attachments?: AttachmentRef[];
  /** Short remarks made on the way to these words; folded behind them. */
  asides?: string[];
}

/** One day's line in the contents. */
export interface StandingDayDto {
  /** YYYY-MM-DD in the conversation's time zone. */
  day: string;
  /** Its first and last entry. */
  from: number;
  to: number;
  /** How many entries of each kind. */
  kinds: Record<StandingKind, number>;
  /** The person's first words that day, one plain line. */
  gist?: string;
  /** What the owner adds to the line of the day. */
  facts?: JsonObject;
}

/** Whole months of days, oldest first; `before` continues to older ones. */
export interface StandingContentsDto {
  timeZone: string;
  today: string;
  /** The server's time, for clocks that disagree with it. */
  now: number;
  days: StandingDayDto[];
  /** The owner's own facts for a week (keyed by its Monday, `week:2026-12-14`)
   *  or a month (`month:2026-11`). */
  spans?: Record<string, JsonObject>;
  /** Pass as `before` for older months (`2026-10`); null at the beginning. */
  before: string | null;
  /** When the person last looked, if the owner keeps it. */
  seenAt?: number;
  /** The days to show open at once, with what they hold (newest page only). */
  open?: StandingDayEntriesDto[];
}

export interface StandingDayEntriesDto {
  day: string;
  entries: StandingEntryDto[];
}

export interface StandingHitDto {
  /** The entry's id. */
  id: string;
  kind: StandingKind;
  at: number;
  day: string;
  /** Plain excerpt and the `[start, end)` ranges in it that matched. */
  snippet: string;
  ranges: Array<[number, number]>;
}

export interface StandingSearchDto {
  /** Newest first. */
  hits: StandingHitDto[];
  /** Every match of the query in the range, all kinds. */
  total: number;
  /** Matches by kind, for the filters; not narrowed by the chosen kinds. */
  kinds: Record<StandingKind, number>;
  /** Pass as `before` for older matches; null when there are none. */
  before: string | null;
  /** No entry holds all the words: these are from the days that hold them all. */
  apart?: true;
  /** Nothing matched as typed: these hold the nearest words. */
  close?: { words: string[] };
}

/** Something that branched off a standing conversation and goes on by itself:
 *  a real chat with its own run. This is only the record that it did. How it
 *  goes is the chat's own state, joined by `sessionId` and never copied here.
 *  In the stream it is an entry of kind `matter`, id `matter:<id>`, at
 *  `spokeAt`, with `data: { matter: id }`; when that is another day than `at`,
 *  a second one `matter:<id>:trace` stands at `at` with `trace: true`. */
export interface StandingMatterDto {
  id: string;
  sessionId: string;
  /** A name of two to five words, not a sentence. */
  title: string;
  /** When it branched off. */
  at: number;
  /** When it last became the person's move, else `at`: its living line stands here. */
  spokeAt: number;
  /** The person's words that began it, one plain line. */
  asked?: string;
  /** The entry it grew from. */
  from?: string;
  /** What it last said about itself, one plain sentence. */
  line?: string;
  /** What that means, with `line`; `waiting` is for other people, `planned` for a moment that is agreed. */
  said?: "result" | "waiting" | "planned" | "done" | "nothing";
  /** With `waiting`: when to look again. With `planned`: the agreed moment. */
  until?: number;
  /** The person put it away. */
  closedAt?: number;
  /** The person silenced its reminders; only they take that back. */
  muted?: boolean;
}

/** `GET <prefix>/matters`: every one the reader may open, oldest first. */
export interface StandingMattersDto {
  matters: StandingMatterDto[];
}

/** The chats of an owner's matters are told apart by their purpose: `agents.matter`. */
export const matterPurpose = (owner: string): string => `${owner}.matter`;
export const isMatterPurpose = (purpose: string | undefined): boolean => !!purpose?.endsWith(".matter");

/** One version of what a matter brought. The newest is the current one. */
export interface StandingResultDto {
  id: string;
  at: number;
  /** `document`, `letter`, `options`, `table`, `picture`, `nothing`, or an owner's own. */
  kind: string;
  /** Data for the view of that kind; never markup or script. */
  value: JsonObject;
  /** What it is, in one plain sentence. */
  sentence: string;
  by: "it" | "person";
  /** The words that called for it. */
  asked?: string;
  /** The version it was made from. */
  from?: string;
}

/** `GET <prefix>/matters/<id>`: results oldest first. */
export interface StandingMatterPageDto {
  matter: StandingMatterDto;
  results: StandingResultDto[];
}
