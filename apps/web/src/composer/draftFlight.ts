// Where a held Send's draft went, shown where it went.
//
// Holding Send keeps the message as a draft (`sendHold.ts`). The hold itself
// is read under the finger, where the ring and the check sit, so what it did
// is shown away from it: a chip carrying the message's first line lifts off
// the composer and flies to the chat's row in the navigator, or, with the
// navigator out of sight (a phone, a closed drawer), to the control that opens
// it. The spot it lands on answers for one beat (`data-draft-landed`), and the
// composer then says in words what happened. A new chat's draft leaves the
// composer with the chip; an open chat's draft stays where it is, since the
// composer text is that chat's draft, so a copy flies.
//
// Landing spots declare themselves with `data-draft-landing`: a navigator row
// carries its session id, a control that opens the navigator carries
// `"navigator"`. The composer never names the navigator's markup.
//
// With motion reduced nothing travels: the landing spot is marked in place for
// the same beat, drawn as the flight's last frame, and the words follow at
// once. No spot on screen at all: the chip only lifts and fades.

import { motionIsReduced } from "../motionPresence.ts";

export const DRAFT_LANDING_ATTR = "data-draft-landing";
export const DRAFT_LANDED_ATTR = "data-draft-landed";
/** A control that opens the navigator: the landing spot when no row is on screen. */
export const DRAFT_LANDING_NAVIGATOR = "navigator";
/** Long enough to follow with the eye, short enough to read as one gesture. */
export const DRAFT_FLIGHT_MS = 560;
/** How long a landing spot keeps its mark. */
export const DRAFT_LANDED_MS = 1_200;
/** Frames a just-created chat's row gets to be rendered before the chip goes
 *  to the navigator control instead. */
const ROW_WAIT_FRAMES = 6;
const FLIGHT_SAMPLES = 16;
const FIRST_LINE_MAX = 80;
const SVG_NS = "http://www.w3.org/2000/svg";

export interface DraftTakeoff {
  /** The start edge of the message's first line, in viewport pixels. */
  x: number;
  y: number;
  rtl: boolean;
  /** The first line, as the person wrote it. */
  line: string;
}

/** The first non-empty line of a message, shortened for the chip and the words. */
export function draftFirstLine(text: string): string {
  const line = text.split("\n").map((part) => part.trim()).find((part) => part !== "") ?? "";
  return line.length > FIRST_LINE_MAX ? `${line.slice(0, FIRST_LINE_MAX - 1).trimEnd()}…` : line;
}

/** Where the message stands in the composer now, read before the composer lets
 *  go of it. Null when there is nothing to carry or the field is not laid out. */
export function captureDraftTakeoff(field: HTMLElement | null | undefined, text: string): DraftTakeoff | null {
  const line = draftFirstLine(text);
  if (!field || !line) return null;
  const rect = field.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return null;
  const style = field.ownerDocument.defaultView?.getComputedStyle(field);
  const rtl = style?.direction === "rtl";
  const padStart = Number.parseFloat((rtl ? style?.paddingRight : style?.paddingLeft) ?? "") || 0;
  const padTop = Number.parseFloat(style?.paddingTop ?? "") || 0;
  return { x: rtl ? rect.right - padStart : rect.left + padStart, y: rect.top + padTop, rtl, line };
}

/** On screen and not covered: the phone's chat stands over its navigator, and
 *  a row scrolled out of its list is hit-tested as the list. */
export function landingOnScreen(element: HTMLElement): boolean {
  const view = element.ownerDocument.defaultView;
  if (!view) return false;
  const rect = element.getBoundingClientRect();
  if (rect.width < 4 || rect.height < 4) return false;
  if (rect.right <= 0 || rect.bottom <= 0 || rect.left >= view.innerWidth || rect.top >= view.innerHeight) return false;
  const visible = (element as { checkVisibility?: (options?: object) => boolean }).checkVisibility;
  if (typeof visible === "function" && !visible.call(element, { checkOpacity: true, checkVisibilityCSS: true })) return false;
  const x = Math.min(Math.max(rect.left + rect.width / 2, 0), view.innerWidth - 1);
  const y = Math.min(Math.max(rect.top + rect.height / 2, 0), view.innerHeight - 1);
  const hit = element.ownerDocument.elementFromPoint?.(x, y) ?? null;
  return hit === null || element === hit || element.contains(hit);
}

/** The chat's own row when one is on screen, else a control that opens the navigator. */
export function findDraftLanding(doc: Document, sessionId: string | null): HTMLElement | null {
  return findRow(doc, sessionId) ?? findSpot(doc, DRAFT_LANDING_NAVIGATOR);
}

function findSpot(doc: Document, value: string): HTMLElement | null {
  for (const element of doc.querySelectorAll<HTMLElement>(`[${DRAFT_LANDING_ATTR}]`)) {
    if (element.getAttribute(DRAFT_LANDING_ATTR) === value && landingOnScreen(element)) return element;
  }
  return null;
}

function findRow(doc: Document, sessionId: string | null): HTMLElement | null {
  return sessionId ? findSpot(doc, sessionId) : null;
}

const landedTimers = new WeakMap<HTMLElement, number>();

/** The landing spot's answer: one beat of the mark, restarted by a second draft. */
export function markDraftLanded(element: HTMLElement): void {
  const view = element.ownerDocument.defaultView;
  if (!view) return;
  const prior = landedTimers.get(element);
  if (prior !== undefined) view.clearTimeout(prior);
  if (element.hasAttribute(DRAFT_LANDED_ATTR)) {
    element.removeAttribute(DRAFT_LANDED_ATTR);
    void element.offsetWidth;
  }
  element.setAttribute(DRAFT_LANDED_ATTR, "");
  landedTimers.set(element, view.setTimeout(() => {
    landedTimers.delete(element);
    element.removeAttribute(DRAFT_LANDED_ATTR);
  }, DRAFT_LANDED_MS));
}

function nextFrame(view: Window): Promise<void> {
  return new Promise((resolve) => {
    // A hidden page runs no frames; the timer keeps the wait bounded.
    const timer = view.setTimeout(resolve, 50);
    view.requestAnimationFrame?.(() => { view.clearTimeout(timer); resolve(); });
  });
}

function makeChip(doc: Document, line: string): HTMLElement {
  const chip = doc.createElement("div");
  chip.className = "draft-flight";
  chip.setAttribute("aria-hidden", "true");
  const icon = doc.createElementNS(SVG_NS, "svg");
  icon.setAttribute("viewBox", "0 0 24 24");
  icon.setAttribute("fill", "none");
  icon.setAttribute("stroke", "currentColor");
  icon.setAttribute("stroke-width", "2.2");
  icon.setAttribute("stroke-linecap", "round");
  icon.setAttribute("stroke-linejoin", "round");
  const pen = doc.createElementNS(SVG_NS, "path");
  pen.setAttribute("d", "M4 20h4L19 9l-4-4L4 16v4zM13.5 6.5l4 4");
  icon.append(pen);
  const label = doc.createElement("span");
  label.textContent = line;
  chip.append(icon, label);
  return chip;
}

const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

interface Point { x: number; y: number }

/** A quadratic arc that rises off the composer first and turns towards the
 *  spot, sampled into keyframes so the curve needs no motion-path support.
 *  The points are the chip's start edge (left, or right in RTL) at its middle
 *  height, and it scales about that edge: a wide chip heading for a small
 *  button in the corner shrinks into it instead of hanging off the screen. */
export function draftFlightKeyframes(start: Point, end: Point, size: { width: number; height: number }, endScale: number, rtl = false): Keyframe[] {
  const control = { x: start.x + (end.x - start.x) * 0.12, y: end.y + (start.y - end.y) * 0.38 };
  const frames: Keyframe[] = [];
  for (let index = 0; index <= FLIGHT_SAMPLES; index += 1) {
    const t = index / FLIGHT_SAMPLES;
    const p = easeInOut(t);
    const x = (1 - p) ** 2 * start.x + 2 * (1 - p) * p * control.x + p ** 2 * end.x;
    const y = (1 - p) ** 2 * start.y + 2 * (1 - p) * p * control.y + p ** 2 * end.y;
    // It takes off a touch small, settles to full size, and shrinks into the spot.
    const scale = t < 0.12 ? 0.92 + (t / 0.12) * 0.08 : 1 + (endScale - 1) * ((t - 0.12) / 0.88) ** 2;
    const opacity = t < 0.1 ? t / 0.1 : t > 0.82 ? 1 - ((t - 0.82) / 0.18) * 0.85 : 1;
    frames.push({
      offset: t,
      transform: `translate(${(rtl ? x - size.width : x).toFixed(1)}px, ${(y - size.height / 2).toFixed(1)}px) scale(${scale.toFixed(3)})`,
      opacity: Number(opacity.toFixed(3)),
    });
  }
  return frames;
}

export interface DraftFlightOptions {
  /** A chat created a moment ago: give its row a few frames to be rendered. */
  waitForRow?: boolean;
  doc?: Document;
}

/** Carries a kept draft from `takeoff` to where it now lives. Resolves when it
 *  has landed (with the spot it landed on, or null when none was on screen). */
export async function flyDraft(takeoff: DraftTakeoff | null, sessionId: string | null, options: DraftFlightOptions = {}): Promise<HTMLElement | null> {
  const doc = options.doc ?? globalThis.document;
  const view = doc?.defaultView;
  if (!doc?.body || !view) return null;
  let landing = findRow(doc, sessionId);
  for (let frame = 0; !landing && options.waitForRow && frame < ROW_WAIT_FRAMES; frame += 1) {
    await nextFrame(view);
    landing = findRow(doc, sessionId);
  }
  landing ??= findSpot(doc, DRAFT_LANDING_NAVIGATOR);
  const reduced = motionIsReduced();
  if (reduced || !takeoff) {
    if (landing) markDraftLanded(landing);
    return landing;
  }
  const chip = makeChip(doc, takeoff.line);
  doc.body.append(chip);
  if (typeof chip.animate !== "function") {
    chip.remove();
    if (landing) markDraftLanded(landing);
    return landing;
  }
  const size = { width: chip.offsetWidth, height: chip.offsetHeight };
  const rtl = takeoff.rtl;
  chip.style.transformOrigin = rtl ? "100% 50%" : "0 50%";
  const start = { x: takeoff.x, y: takeoff.y + size.height / 2 };
  let end: Point;
  let endScale: number;
  if (landing) {
    const rect = landing.getBoundingClientRect();
    const toward = (edge: number, by: number) => (rtl ? edge - by : edge + by);
    if (rect.width > 120) {
      // A wide row takes the chip where its title starts.
      endScale = 0.6;
      end = { x: toward(rtl ? rect.right : rect.left, 16), y: rect.top + rect.height / 2 };
    } else {
      // A button takes it whole, centred on it.
      endScale = Math.min(0.5, Math.max(0.18, rect.width / Math.max(size.width, 1)));
      const scaled = size.width * endScale;
      end = { x: toward(rtl ? rect.right : rect.left, (rect.width - scaled) / 2), y: rect.top + rect.height / 2 };
    }
  } else {
    end = { x: start.x, y: start.y - 48 };
    endScale = 0.9;
  }
  const duration = landing ? DRAFT_FLIGHT_MS : Math.round(DRAFT_FLIGHT_MS * 0.7);
  const cleanup = view.setTimeout(() => chip.remove(), duration + 400);
  try {
    await chip.animate(draftFlightKeyframes(start, end, size, endScale, rtl), { duration, easing: "linear", fill: "forwards" }).finished;
  } catch {
    // Cancelled (the page went away); the chip is removed all the same.
  }
  view.clearTimeout(cleanup);
  chip.remove();
  if (landing?.isConnected) markDraftLanded(landing);
  return landing?.isConnected ? landing : null;
}
