// What a variant tells the shared canvas: who speaks, what its own entries look
// like and what may be done with them. Everything else (time, folding, search,
// the way back, following an answer) is the same for every counterpart.
import type { ComponentType, ReactNode } from "react";
import type { AttachmentRef } from "@polyth/contracts";
import type { StandingEntryDto, StandingHitDto } from "@polyth/contracts/standing";
import type { ThreadWordsProps } from "../../../apps/web/src/components/composer/threadWords.ts";
import type { ResultView } from "./matters/views.tsx";
import type { LucideIcon, MenuEntry } from "../../../apps/web/src/components/ui/index.ts";
import type { StandingStance } from "../src/rhythm.ts";
import type { StandingSpan } from "../src/telescope.ts";
import type { StandingTalk } from "./talk.ts";
import type { StandingStream } from "./stream.ts";

export interface StandingWho {
  /** The counterpart's name. */
  name: string;
  /** What the reader is called beside their own words: "Ти", "Ви". */
  you: string;
  /** Its mark, still or at work; `small` beside a line of text. */
  mark: ComponentType<{ working: boolean; small?: boolean }>;
}

export interface StandingEntryProps {
  entry: StandingEntryDto;
  /** Its day is over: what it says stays, what it asks is no longer asked. */
  past: boolean;
  /** That, or the person has spoken since: its small actions wait behind a tap. */
  settled: boolean;
  /** A part of the day begins with it. */
  opens: boolean;
  /** Its words are being written now. */
  writing: boolean;
}

/** One kind of entry. `you` and `them` have views of their own that a variant may replace. */
export interface StandingKindView extends StandingStance {
  view: ComponentType<StandingEntryProps>;
  /** Neighbours of this kind as one: six checks without news are a line. */
  gathered?: ComponentType<{ entries: readonly StandingEntryDto[]; past: boolean }>;
  /** What a found one is called: "Підсумок тижня". `you` and `them` are told by name and hour. */
  name?: string;
}

export type StandingKinds = Readonly<Record<string, StandingKindView>>;

export interface StandingViews {
  /** What the row of views is, for a screen reader. */
  label: string;
  /** The first one is the conversation itself. */
  /** With an icon for each they stand in the name's own line, named to a pointer and a screen reader. */
  items: ReadonlyArray<{
    id: string; label: string; icon?: LucideIcon;
    /** Something in it is not kept yet. */
    marked?: boolean;
    /** Opened now and then: it stands in the head's menu, not in the line. */
    tucked?: boolean;
    /** Said under its name in the menu. */
    detail?: string;
  }>;
  current: string;
  /** The view that stands beside the conversation: on a phone a swipe leads there and back. */
  beside?: string;
  /** The view behind ⋯, in place of a menu. ⋯ opens and closes it; the other tucked views are pages under it, whose Back leads
   *  to it. Where the conversation has room it stands beside it, as History does. */
  more?: string;
  onChange(id: string): void;
  /** The page of any other view; `beside`: it stands beside the conversation, under the head that names who this is. */
  render(id: string, beside: boolean): ReactNode;
}

export interface StandingHistoryOptions {
  /** Filters by what an entry is, after "everything" and "my words". */
  chips?: ReadonlyArray<{ id: string; label: string; kinds: readonly string[] }>;
  /** Kinds worth reading again: their newest entries stand under the calendar. */
  worth?: readonly string[];
  /** The owner's own block under the calendar. */
  extra?: ReactNode;
}

/** What the reader is brought to. */
export interface StandingTarget {
  day: string;
  /** The entry; without one the day itself. */
  id?: string;
  /** Or a week or a month around the day, by its span key, as a whole. */
  part?: string;
  /** Words to mark in it. */
  words?: readonly string[];
}

/** Where the reader is brought back to. */
export interface StandingReturn {
  label: string;
  go(): void;
}

/** How words go out when it is not the owner's usual way. */
export interface StandingSending {
  attachments?: readonly AttachmentRef[];
  /** In place of the owner's `send`; `id` is this submission's. */
  deliver?(id: string): Promise<unknown>;
  /** Not said in the conversation at all: words about one thing in it. When
   *  they do not arrive they come back to the field. */
  aside?(): Promise<unknown>;
}

/** What the owner adds to the field; the rest of it is the same for every counterpart. */
export interface StandingField extends Pick<ThreadWordsProps, "menu" | "chip" | "lastSent" | "disabled"> {
  /** The field is the composer of an ordinary chat, on the page of a matter too; one plain field without this.
   *  `config` stands over the words, where a chat says which model answers. */
  chat?: { config?: ReactNode };
  /** Called as the words go out: how, when it is not the usual way. */
  take?(text: string, attachments: readonly AttachmentRef[]): StandingSending | undefined;
}

/** An owner whose stream has matters gives these; the lines, the ring and the list come from the base. */
export interface StandingMattersProps {
  /** The ordinary chat of a matter, from the end of its page. */
  open(sessionId: string): void;
  /** How its own kinds of results are drawn; they come before the base's. */
  results?: readonly ResultView[];
  /** Bring the reader to the page of a matter or to the list, as a notice does. A
   *  new object goes again, and so does "list" after it was taken away; taking it
   *  away stops nothing. A matter that is closed or gone opens the conversation. */
  show?: { id: string } | "list";
  /** What the list is called: "Справи", "Що в роботі". */
  title?: string;
  /** The counterpart says "ти". */
  informal?: boolean;
}

export interface StandingProps {
  stream: StandingStream;
  who: StandingWho;
  /** What begins the head: a page that takes the chat's place on a phone brings the way back to the navigator. */
  headStart?: ReactNode;
  kinds?: StandingKinds;
  /** The voice behind the stream: `useStandingTalk` for a chat, the owner's own for anything else. */
  talk: StandingTalk;
  /** What it does before its first words: "Думаю над відповіддю". */
  thinking: string;
  /** Deliver the person's words; `id` is this submission's, and comes back as the entry's `clientId`. */
  send(text: string, id: string, attachments?: readonly AttachmentRef[]): Promise<unknown>;
  placeholder: string;
  /** Ask for the last answer again; the last words are sent again out of sight when absent. */
  retry?(): Promise<unknown>;
  /** One sentence under the name: what to expect. */
  status?: string;
  /** It waits for the person. */
  waits?: boolean;
  views?: StandingViews;
  /** The menu behind ⋯, when no view stands there (`views.more`). */
  menu?: readonly MenuEntry[];
  history?: StandingHistoryOptions;
  /** Put the owner's open matters into today, or take out what they already show. */
  today?(entries: readonly StandingEntryDto[]): readonly StandingEntryDto[];
  /** What the page still waits for, told over the field once it has left the view: an entry, or a `data-holds` inside one. */
  awaits?: {
    id: string; label: string;
    /** The day it stands in, when that is not today. */
    day?: string;
    /** `status` speaks of it, so a press on the status leads there; said in these words where the head is narrow. */
    inStatus?: string;
  } | null;
  /** What stands first in an open week or month. */
  lead?: ComponentType<{ span: StandingSpan }>;
  /** What made a folded time different, when the server's own line is not it. */
  gist?(span: StandingSpan): string | null;
  /** Actions on one entry beside copy and quote. */
  entryActions?(entry: StandingEntryDto): readonly StandingAction[];
  /** Everything about one entry, under its actions (one called "reply" stands in for quoting): a sheet on a phone, beside the
   *  message on a wide screen. With it a long press or the second button opens them. */
  details?(entry: StandingEntryDto): ReactNode;
  /** The chats the stream is taken from. A message whose chat is known has the sign that opens it whole, over the
   *  conversation: under it, and beside words selected in it. */
  chats?: {
    of(entry: StandingEntryDto): string | null;
    /** The same chat as an ordinary one, from the head of that window. */
    open(sessionId: string): void;
  };
  /** Both sides speak in bubbles and a day is one quiet word (messenger.css). */
  bubbles?: boolean;
  /** Which stream it is, for what the device remembers of it: the days a person folded. */
  remember?: string;
  /** A side column where a page has room for three; History takes its place while it is open. */
  side?: { title: string; content: ReactNode; onClose?(): void } | null;
  /** Cards above the composer. */
  cards?: ReactNode;
  field?: StandingField;
  matters?: StandingMattersProps;
  maxLength?: number;
  /** Files may go with the words: they are kept in this project's inbox and come to `send`. */
  files?: { projectId: string; /** Why the words take none now. */ off?: string };
  /** The whole page for a while: a practice under way. */
  over?: ReactNode;
  /** Sheets and popovers of its owner: they may speak to the conversation but have no place in it. */
  surfaces?: ReactNode;
  /** Closes what lies over the conversation; the device's own Back does it too. */
  onOverBack?: () => void;
  /** What stands in a conversation that has not begun. */
  empty?: ReactNode;
  /** Go there now; a new object goes again. */
  target?: (StandingTarget & { back?: StandingReturn }) | null;
  /** Go to the end of the conversation, from wherever the reader is; a new object goes again. */
  latest?: object | null;
  /** For the owner's styles: `.standing[data-kind="coach"]`. */
  kind?: string;
  /** One of the palette's names, for the mark. */
  tint?: string;
  className?: string;
}

export interface StandingAction {
  id: string;
  label: string;
  icon: LucideIcon;
  /** It is a choice, and this is how it stands. */
  pressed?: boolean;
  run(entry: StandingEntryDto): void;
}

export type { StandingHitDto };
