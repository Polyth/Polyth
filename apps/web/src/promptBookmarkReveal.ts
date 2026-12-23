/** When the following prompt island shows (Settings → Chat → Prompt
 * navigation): it stands in for the prompt whose answer is at the top of the
 * reading area once that prompt's bubble has scrolled past the dock line,
 * coming out of that line as the bubble goes behind it (promptHandoff),
 * gives the place back once the bubble comes back below that line, and
 * tucks away while the chat scrolls down (followScrollIntent) after the
 * hand-over has held it out a while (HANDOFF_HOLD_PX), or until the reader
 * stops right after a prompt has gone (surfaceScrollIntent). */

export interface PromptRowBox {
  top: number;
  bottom: number;
  /** The bubble's horizontal edges and layout width, when the row has a bubble. */
  left?: number;
  right?: number;
  width?: number;
}

export interface PromptReveal {
  /** Index into the prompts of the one owning the top of the reading area; -1 = none. */
  index: number;
  /** That prompt has left through the top edge. */
  away: boolean;
}

/** How far a returning prompt's bubble must be back below the dock line
 * before the island dives back behind it, so a prompt resting on the line
 * never flickers the island. A fixed distance, not a share: a tall bubble
 * would otherwise come back a long way under the island. */
export const PROMPT_RETURN_SLACK_PX = 16;

interface MeasuredNode {
  getAttribute(name: string): string | null;
  getBoundingClientRect(): { top: number; bottom: number };
  querySelector?(selector: string): MeasuredBubble | null;
  offsetTop?: number;
}

interface MeasuredBubble {
  getBoundingClientRect(): { left: number; right: number };
  offsetParent: unknown;
  offsetTop: number;
  offsetHeight: number;
  offsetWidth: number;
}

/** Each prompt's box, in prompt order; null when the row is not rendered
 * (timeline windowing). A pending send counts until its message replaces it.
 * A row with a bubble reports the bubble's layout box: an entering bubble
 * runs a `transform` entrance, which its client rect would include, so its
 * block edges come from the untransformed row plus the bubble's offset
 * inside it. */
export function promptRowBoxes(
  timeline: { querySelectorAll(selector: string): Iterable<MeasuredNode> },
  ids: readonly string[],
): Array<PromptRowBox | null> {
  const wanted = new Set(ids);
  const boxes = new Map<string, PromptRowBox>();
  for (const node of timeline.querySelectorAll("[data-msg-id], [data-pending-send]")) {
    const id = node.getAttribute("data-msg-id") ?? node.getAttribute("data-pending-send");
    if (id === null || !wanted.has(id) || boxes.has(id)) continue;
    const row = node.getBoundingClientRect();
    const bubble = node.querySelector?.(":scope > .bubble") ?? null;
    if (!bubble) {
      boxes.set(id, { top: row.top, bottom: row.bottom });
      continue;
    }
    const inside = bubble.offsetParent === node ? bubble.offsetTop : bubble.offsetTop - (node.offsetTop ?? 0);
    const { left, right } = bubble.getBoundingClientRect();
    const top = row.top + inside;
    boxes.set(id, { top, bottom: top + bubble.offsetHeight, left, right, width: bubble.offsetWidth });
  }
  return ids.map((id) => boxes.get(id) ?? null);
}

/** The prompt that owns the top of the reading area is the last one starting
 * above `readingTop`; it is away once its whole row is above that line. The
 * timeline renders its rows as a suffix (timelineWindow.ts), so a prompt that
 * is not rendered sits above every rendered one: when no rendered prompt
 * starts above the line, the newest unrendered one owns the top and is away.
 * The caller only asks once the transcript has rendered rows. `wasAway` adds
 * the slack for a prompt coming back. */
export function promptReveal(
  rows: ReadonlyArray<PromptRowBox | null>,
  readingTop: number,
  wasAway = false,
): PromptReveal {
  let index = -1;
  let box: PromptRowBox | null = null;
  let firstRendered = -1;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!row) continue;
    if (firstRendered < 0) firstRendered = i;
    if (row.top >= readingTop) break;
    index = i;
    box = row;
  }
  if (box) {
    const slack = wasAway ? PROMPT_RETURN_SLACK_PX : 0;
    return { index, away: box.bottom <= readingTop + slack };
  }
  if (firstRendered > 0) return { index: firstRendered - 1, away: true };
  if (firstRendered < 0 && rows.length > 0) return { index: rows.length - 1, away: true };
  return { index: -1, away: false };
}

/** How far the island is out of the dock line, 0 (behind it) to 1 (whole),
 * following the scroll: the prompt's bubble goes up behind the line and the
 * island comes out of that same line at the same pace, whole once the
 * bubble's bottom is `rise` px past it; the next prompt's bubble, coming up
 * to the line, pushes it back behind the line the same way. That prompt rests
 * `rest` px below the line (the place a sent prompt goes to, promptGap): the
 * island is behind the line by then, and still whole while the bubble has a
 * `rise` to go there. A prompt that is not rendered is long gone, so its
 * island is whole unless pushed. */
export function promptHandoff(
  rows: ReadonlyArray<PromptRowBox | null>,
  index: number,
  readingTop: number,
  rise: number,
  rest = 0,
): number {
  if (index < 0 || index >= rows.length) return 0;
  const span = Math.max(1, rise);
  const fraction = (value: number) => Math.min(1, Math.max(0, value / span));
  const own = rows[index];
  const out = own ? fraction(readingTop - own.bottom) : 1;
  const next = rows.slice(index + 1).find((row): row is PromptRowBox => row !== null);
  return Math.min(out, next ? fraction(next.top - readingTop - rest) : 1);
}

/** Once its prompt has gone up past the dock line while the reader goes
 * down, the island stays out over this much more reading before it tucks
 * away, so the hand-over is seen. */
export const HANDOFF_HOLD_PX = 280;

/** Which way the reader is going, from the transcript's scroll offsets. */
export interface ScrollIntent {
  /** The last offset seen. */
  top: number;
  /** Distance travelled in the current direction: down positive, up negative. */
  travel: number;
  /** Scrolling down: the island keeps out of the text being read. */
  tucked: boolean;
}

/** Downward travel that tucks the island away: a reader moving on through the
 * answer (or an answer streaming in under a followed tail). */
export const TUCK_AFTER_PX = 12;
/** Upward travel that brings it back: looking back is when it is wanted. */
export const UNTUCK_AFTER_PX = 4;
/** How close to the end of the transcript still counts as resting on it. */
const SCROLL_END_EPSILON_PX = 1;

export function scrollIntent(top: number): ScrollIntent {
  return { top, travel: 0, tucked: false };
}

/** The intent after the transcript scrolled to `top`, of at most `max`
 * (scrollHeight - clientHeight). Travel restarts at a reversal, so a hand
 * resting on the glass (sub-pixel jitter) never toggles the island, while a
 * deliberate move either way does at once. Only the reader's own way counts:
 * a rubber-band overscroll reports offsets outside the range and then comes
 * back, so offsets are clamped to it, and an offset that went up yet still
 * rests on the end is the end itself moving up (the content got shorter),
 * not a look back. */
export function followScrollIntent(intent: ScrollIntent, top: number, max = Number.POSITIVE_INFINITY): ScrollIntent {
  const at = Math.min(Math.max(0, top), Math.max(0, max));
  const delta = at - intent.top;
  if (delta === 0) return intent;
  if (delta < 0 && at >= max - SCROLL_END_EPSILON_PX) return { ...intent, top: at };
  const travel = Math.sign(delta) === Math.sign(intent.travel) ? intent.travel + delta : delta;
  const tucked = travel >= TUCK_AFTER_PX ? true : travel <= -UNTUCK_AFTER_PX ? false : intent.tucked;
  return { top: at, travel, tucked };
}

/** How long the reader holds the transcript still, after scrolling a prompt
 * up past the dock line, before its island surfaces there. */
export const SURFACE_AFTER_REST_MS = 360;

/** The intent once the reader has come to rest just after a prompt went up
 * past the dock line: the island surfaces in its place, and travel restarts,
 * so reading on tucks it away again. Only a prompt's departure surfaces it
 * this way (PromptBookmark.tsx); otherwise a tucked island waits for a look
 * back up, as the content goes. */
export function surfaceScrollIntent(intent: ScrollIntent): ScrollIntent {
  return intent.tucked ? { top: intent.top, travel: 0, tucked: false } : intent;
}

/** The widest the island (and a bubble folded into it) gets, and that share
 * of the reading column on a narrow one. */
export const PROMPT_DOCK_MAX_PX = 232;
export const PROMPT_DOCK_MAX_SHARE = 0.64;

/** The island's width for a bubble `bubbleWidth` wide in a column `columnWidth`
 * wide: the bubble's own width, capped. The bubble's fold keeps the same width
 * at its inline end, so the island lands exactly on it. */
export function promptDockWidth(bubbleWidth: number, columnWidth: number): number {
  return Math.max(0, Math.min(bubbleWidth, PROMPT_DOCK_MAX_PX, columnWidth * PROMPT_DOCK_MAX_SHARE));
}
