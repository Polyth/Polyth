/**
 * Where the transcript rests. Pure geometry, in the scroller's own content
 * pixels; Timeline.tsx measures it, writes it and glides the rows
 * (timelineLift.ts).
 *
 * One rule on every screen size:
 * - a prompt the reader sends goes to the top of the reading area and stays
 *   there; its answer fills the screen below it and nothing moves;
 * - once the answer reaches the line above the composer, the view follows it
 *   there, line by line;
 * - nothing the reader sees moves down because something below it got
 *   shorter: the blank under the tail is held instead, up to half a screen;
 * - any move back up hands the view to the reader until they come back;
 * - what they open unfolds in place, and the view makes room for it only where
 *   it would end under the composer.
 */

/** A followed view this close to the end of its range rests on it. */
export const TIMELINE_TAIL_EPSILON = 2;

/** A reader who left the tail and comes back down to within this much of it
 *  follows it again: about two lines, so nobody has to hit the exact end. */
export const TIMELINE_REJOIN_PX = 48;

/** How much of the reading area held blank may take under the tail. */
const TIMELINE_HOLD_RATIO = 0.5;

/** A tall prompt ends this far down the reading area, so its answer always
 *  has room to start in view. */
const TIMELINE_PROMPT_RATIO = 0.5;

/** How much of the reading area something the reader opens is given at once. */
const TIMELINE_REVEAL_RATIO = 0.5;

/** The gap above a prompt at the top is the gap between rows, never more than
 *  this: a wider one would leave a strip of the previous turn over it. */
const TIMELINE_PROMPT_GAP_MAX_PX = 24;

const finite = (value: number, fallback = 0): number => (Number.isFinite(value) ? value : fallback);

/** How far below the top of the reading area a prompt at the top rests, for
 *  the gap kept between rows. */
export function promptGap(gap: number): number {
  return Math.min(Math.max(0, finite(gap)), TIMELINE_PROMPT_GAP_MAX_PX);
}

/** How much of a tall prompt goes above the top of the reading area. Taken
 *  once, when it is sent: a keyboard that comes or goes later changes the
 *  reading area, and must not move the prompt. */
export function promptLead(prompt: { height: number; gap: number; reading: number }): number {
  return Math.max(0, promptGap(prompt.gap) + Math.max(0, finite(prompt.height))
    - Math.max(0, finite(prompt.reading)) * TIMELINE_PROMPT_RATIO);
}

/** The scroll position that keeps a prompt at the top of the reading area. */
export function promptAnchorScroll(prompt: {
  /** Layout top of the prompt, in content pixels. */
  top: number;
  /** Floating chrome over the top of the scrollport. */
  inset: number;
  /** The gap between rows. */
  gap: number;
  /** See promptLead. */
  lead: number;
}): number {
  const gap = promptGap(prompt.gap);
  const top = finite(prompt.top) - Math.max(0, finite(prompt.inset)) - gap;
  // The first prompt of a chat already stands there.
  return (top <= gap ? 0 : top) + Math.max(0, finite(prompt.lead));
}

/** Rows kept where they are although the transcript below them got shorter. */
export interface TimelineHold {
  scroll: number;
  /** Height of the conversation surface it was taken at. */
  surface: number;
}

interface TimelineTailGeometry {
  /** Where the transcript ends, with nothing held below it. */
  content: number;
  /** The end of `content` that is not transcript: a pending card, a notice.
   *  It pushes the rows up while it is there and gives the place back. */
  trailing: number;
  /** From the top of the scrollport down to the line the tail rests on. */
  port: number;
  /** Height of the reading area: below the chrome, above that line. */
  reading: number;
  /** The scroll that keeps the reader's prompt at the top; null without one. */
  anchor: number | null;
}

interface TimelineTailInput extends TimelineTailGeometry {
  /** Height of the conversation surface: the window less the keyboard. */
  surface: number;
  hold: TimelineHold | null;
}

export interface TimelineBlank {
  /** Blank a prompt at the top needs below its turn. */
  runway: number;
  /** Further blank that keeps the rows over something that got shorter. */
  floor: number;
}

interface TimelineRest extends TimelineBlank {
  scroll: number;
}

/** The furthest a view may keep the tail above its line: over a prompt's own
 *  runway, or half a reading area of held blank. */
function holdLimit(tail: TimelineTailGeometry): number {
  const settled = tail.content - tail.trailing - tail.port;
  return Math.max(settled + Math.max(0, tail.reading) * TIMELINE_HOLD_RATIO, tail.anchor ?? 0, 0);
}

/** The blank that makes `scroll` the end of the range (or more of it, up to
 *  the prompt's own place). The top of a chat needs none. */
function restAt(tail: TimelineTailGeometry, scroll: number): TimelineRest {
  const needed = (at: number) => at > 0 ? Math.max(0, at + tail.port - tail.content) : 0;
  const runway = needed(tail.anchor ?? 0);
  return { scroll, runway, floor: Math.max(0, needed(scroll) - runway) };
}

/** Where a view that follows the tail rests, and the hold that remains: null
 *  once the transcript has grown over it. */
export function timelineTail(tail: TimelineTailInput): TimelineRest & { hold: TimelineHold | null } {
  const rest = Math.max(0, tail.content - tail.port);
  const pinned = tail.anchor ?? 0;
  if (tail.hold === null) return { ...restAt(tail, Math.max(rest, pinned)), hold: null };
  // A keyboard that leaves (a window that grows) takes held rows down with the
  // composer, as far as their prompt's own place.
  const grown = Math.max(0, tail.surface - tail.hold.surface);
  const ridden = Math.max(tail.hold.scroll - grown, Math.min(tail.hold.scroll, pinned));
  const held = Math.min(ridden, holdLimit(tail));
  // A card at the end is no transcript: it neither uses a hold up nor ends it.
  const settled = Math.max(0, tail.content - tail.trailing - tail.port);
  if (settled >= held || Math.abs(held - pinned) < 1) {
    // Grown over, or simply the prompt's place. A reader who came back above
    // their prompt's place is carried on from there, never pulled to it.
    const carried = settled < pinned && settled >= held;
    return {
      ...restAt(tail, Math.max(rest, carried ? settled : pinned)),
      hold: carried ? { scroll: settled, surface: tail.surface } : null,
    };
  }
  return {
    ...restAt(tail, Math.max(rest, held)),
    hold: held === ridden ? tail.hold : { scroll: held, surface: tail.surface },
  };
}

/** The same transcript under a reader who left the tail: their own position,
 *  and the blank that keeps the browser from clamping it when rows below
 *  fold. */
export function timelineReaderPosition(tail: TimelineTailGeometry & {
  scroll: number;
  /** How much the conversation surface has just grown: a keyboard that leaves
   *  takes a view that would end in blank down with the composer. */
  grown?: number;
}): TimelineRest {
  const rest = Math.max(0, tail.content - tail.port);
  const ridden = Math.max(
    Math.min(tail.scroll, Math.max(rest, tail.anchor ?? 0)),
    tail.scroll - Math.max(0, tail.grown ?? 0),
  );
  return restAt(tail, Math.max(0, Math.min(ridden, Math.max(rest, holdLimit(tail)))));
}

/** How far the view rises to show what the reader opened. It unfolds below the
 *  control they pressed, which stays where it is unless that would end under
 *  the composer: then the rows make room for it, half a reading area at most,
 *  so the control never leaves the view. */
export function timelineReveal(tail: {
  scroll: number;
  /** As in TimelineTailGeometry. */
  port: number;
  reading: number;
  /** The end of the pressed control, and of what unfolded below it. */
  from: number;
  end: number;
}): number {
  const shown = Math.min(tail.end, tail.from + Math.max(0, tail.reading) * TIMELINE_REVEAL_RATIO);
  return Math.max(0, shown - tail.scroll - tail.port);
}

/** An open question at the end of the transcript, in content pixels. */
export interface TimelineAsk {
  /** Scroll that puts the text it is about (or the card, without one) at the
   *  top of the reading area. */
  start: number;
  /** The card. */
  top: number;
  height: number;
}

/** How much of the reading area a question may take from a text too tall to
 *  stand above it whole: its title, its words and its pinned buttons. */
const TIMELINE_ASK_RATIO = 0.3;

/** Where a view that follows the tail rests while a question is open. A card
 *  that fits below its text rests on the composer edge as any other. A taller
 *  one stops where that text begins, so nobody is asked about something they
 *  cannot see; under a text taller than the view it shows its own beginning.
 *  A view that already stands further down is never taken back. */
export function timelineAskScroll(tail: {
  /** Where the tail would rest, and where the view stands. */
  rest: number;
  stood: number;
  port: number;
  reading: number;
  ask: TimelineAsk | null;
}): number {
  if (tail.ask === null) return tail.rest;
  const shown = Math.min(tail.ask.height, Math.max(0, tail.reading) * TIMELINE_ASK_RATIO);
  return Math.max(0, Math.min(tail.rest, Math.max(tail.stood, tail.ask.start, tail.ask.top + shown - tail.port)));
}

interface TimelineFollowSample {
  scrollTop: number;
  previousScrollTop: number;
  /** Transcript hidden below the line the tail rests on, in pixels. */
  hiddenBelow: number;
  following: boolean;
  /** Input captured before the scroll event. Layout reflow has no intent. */
  readerIntent?: "toward-history" | "toward-tail" | null;
}

/** Whether the view still follows the tail after a scroll. Browser layout
 *  correction is never reader intent: wheel, touch, keyboard and scrollbar
 *  handlers own the leaving; resize observers, blank giving way and composer
 *  reflow carry no intent.
 *
 *  Any move back up hands the view to the reader at once, however small. They
 *  take the tail again by moving down until it is in view, or nearly. */
export function timelineFollows(sample: TimelineFollowSample): boolean {
  if (sample.readerIntent === "toward-history") return false;
  if (sample.following) return true;
  return sample.readerIntent === "toward-tail"
    && sample.scrollTop > sample.previousScrollTop + 0.25
    && sample.hiddenBelow <= TIMELINE_REJOIN_PX;
}
