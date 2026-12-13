/* Draws the pinned projects of the phone Navigator (navigatorPinLayout.ts)
 * over its list, frame by frame, without React renders.
 *
 * Three pieces, so the list keeps its native scrolling and nothing lags at
 * rest:
 *  - Each project's real header is `position: sticky` on its own dock line
 *    (`--nav-pin-top`), so the header the user taps, and the menus it opens,
 *    stop exactly where the pinned card is drawn, by the browser itself.
 *  - The cards are drawn in `.mobile-nav-pins`, a layer over the list that
 *    never takes a touch; the list itself is masked above and below the two
 *    stacks, so whatever scrolled under them disappears on any material,
 *    translucent glass included. On island looks the island running on
 *    under the bottom stack ends a section gap above it, with its own round
 *    corners (`pinListEnd`), so it never runs into the next project's card.
 *  - A mask does not stop hits, so `.mobile-nav-pin-shield`, a sticky,
 *    invisible layer inside the list, covers the two stacks: a touch there
 *    still scrolls the list (and still reaches the drawer's own swipes), but
 *    never presses a chat hidden under a card. A tap on it goes to the card.
 *
 * The cards only move while a section docks or leaves; then they follow the
 * scroll event of the same frame. Every card is a closed project's height;
 * the bottom stack draws the cards behind its front one smaller with a
 * transform from their start corner, each laid out wider by as much so it
 * still spans its row (a header row's worth of layout, contained in the card,
 * and only while a card changes size).
 *
 * A finger sliding over the bottom stack (`slideStart`/`slideMove`/`slideEnd`)
 * turns it into a wheel of every project (`layoutWheel`). The wheel draws
 * copies of the cards, each cloned on first sight into `.mobile-nav-wheel`
 * over the layer and dropped when the slide ends, so the stacks underneath
 * keep their own state; the list's mask draws back to the wheel's top as it
 * opens. Only the cards' boxes, opacity and the mask change per frame, written
 * from one animation frame however fast the finger reports; the list itself
 * is never laid out again. Lifted on another project, the wheel fades while the list goes
 * there; lifted where it started, it turns back onto the stack it came from.
 *
 * The list scrolls natively; the cards and the mask follow it from a scroll
 * event, a frame or more late (on a phone saving battery the page draws at
 * half rate). A real header its card stands for is therefore hidden
 * (`data-pin-covered`): in step it lies under its card or the mask anyway,
 * and in the late frames the stale mask no longer shows a second, clipped
 * copy of the header beside its card. */

import {
  layoutPins,
  layoutWheel,
  pinDockLine,
  pinListEnd,
  wheelFocus,
  wheelReach,
  wheelTurn,
  type PinCard,
  type PinLayout,
  type PinMetrics,
} from "./navigatorPinLayout.ts";
import { motionDurationMs } from "../../motionPresence.ts";

interface NavigatorPinsOptions {
  /** At most this many projects pinned on each edge. */
  max: number;
}

export type PinEdge = "top" | "bottom";

export interface NavigatorPins {
  /** The scroll position that pins the section's header in full, with its
   *  content starting right under it. */
  targetFor(section: HTMLElement): number;
  /** Before a pinned project folds or opens, put its top on its dock line,
   *  so its header stays where the finger is and the list does not jump. */
  alignIfPinned(projectId: string): void;
  /** The section's dock line, px from the top of the list's viewport. */
  dockFor(section: HTMLElement): number;
  /** The project id of the card under a viewport point, if any. */
  cardAt(clientY: number): string | null;
  /** The stack a viewport point is over, if any. */
  edgeAt(clientY: number): PinEdge | null;
  /** The stack whose "+k" is under a viewport point (within a finger's
   *  reach of it), if any. */
  moreAt(clientX: number, clientY: number): PinEdge | null;
  /** The project the list is in: the one pinned in full, else the first one
   *  in sight. */
  inView(): string | null;
  /** A finger at `clientY` (event time `time`, ms) starts sliding over the
   *  bottom stack: it turns into a wheel of every project, its front card's
   *  project in focus. False when there is no bottom stack. */
  slideStart(clientY: number, time: number): boolean;
  /** The finger moved: the wheel turns with it (`wheelTurn`; up brings later
   *  projects). Returns the project in focus. */
  slideMove(clientY: number, time: number): string | null;
  /** The finger lifted (`commit`) or the slide was cancelled: the wheel folds
   *  away. Returns the project in focus when `commit` and the focus left the
   *  project it started on (the caller sends the list there), else null and
   *  the wheel turns back onto the stack. */
  slideEnd(commit: boolean): string | null;
  /** Re-measures (sections added, moved, opened or closed). */
  refresh(): void;
  detach(): void;
}

interface Measure {
  sections: HTMLElement[];
  /** Each section's own header (what sticks and what a card pictures). */
  heads: (HTMLElement | null)[];
  ids: string[];
  metrics: PinMetrics;
  inset: { left: number; right: number }[];
  /** The list's width, and whether it runs right to left (a smaller deck
   *  card is laid out wider from its start edge). */
  width: number;
  rtl: boolean;
  /** Each section's bottom corner radius (an island look's round end). */
  radii: number[];
  /** Space between two sections. */
  gap: number;
  fade: number;
}

const SECTION = ":scope > .mobile-nav-project[data-project-id]";
const MASK_PARTS = ["image", "position", "size", "repeat"] as const;

/** The list's mask, one entry per layer. */
interface MaskLayers {
  image: string[];
  position: string[];
  size: string[];
}

const px = (value: number) => `${Math.round(value * 100) / 100}px`;

/** A card's transform: where it is and, behind a deck's front, how small. */
const cardTransform = (top: number, scale: number) =>
  `translate3d(0, ${px(top)}, 0)${scale < 1 ? ` scale(${scale.toFixed(4)})` : ""}`;

/** The parts of a card whose look follows its depth and actions. */
interface CardParts {
  head: HTMLElement | null;
  actions: HTMLElement | null;
  more: HTMLElement | null;
}

/** A 0..1 amount as a style value. */
const amount = (value: number) => String(Math.round(Math.min(1, Math.max(0, value)) * 1000) / 1000);
/** A card behind the front one is quieter, the deeper the more. */
const quiet = (depth: number) => amount(1 - Math.min(Math.max(0, depth), 3) * .14);

/** Writes one inline style only where it changes ("" = the stylesheet's). */
function setStyle(element: HTMLElement | null, property: string, value: string) {
  if (element && element.style.getPropertyValue(property) !== value) element.style.setProperty(property, value);
}

/** Projects the wheel shows above its focus. */
const WHEEL_ABOVE = 3;
/** The soft edge where the list gives way to the wheel. */
const WHEEL_FADE = 28;
const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

/** Ease-out for the veil and the fold, close to `--motion-ease`. */
const easeOut = (t: number) => 1 - (1 - t) ** 3;

interface Wheel {
  /** Focus as the finger set it (before the ends give). */
  raw: number;
  /** The focus it started on. */
  start: number;
  /** The last finger sample, and its speed (px/ms, smoothed). */
  y: number;
  at: number;
  speed: number;
  /** The bottom stack it opened from. */
  line: number;
  shown: number;
  /** Its copies of the cards, by project index. */
  clones: Map<number, HTMLElement>;
  /** The finger has lifted: "home" turns back onto the stack it came from,
   *  "away" fades while the list goes to the chosen project. */
  fold: { mode: "home" | "away"; from: number; at: number; ms: number } | null;
}

/** What the last driver measured for the dock lines (one look, one density). */
let rememberedDock: { slot: number; offset: number; max: number } | null = null;

/** The dock line the last measured list gave the header at `index`, for the
 *  next list to render it with. A drawer opens as a fresh list; written after
 *  its first style pass, the lines restyled every row once more. Unknown
 *  until a list has been measured, and after the pin count changed. */
export function rememberedDockLine(index: number, max: number): string | undefined {
  if (!rememberedDock || rememberedDock.max !== max) return undefined;
  return px(pinDockLine(index, max, rememberedDock.slot) + rememberedDock.offset);
}

export function attachNavigatorPins(
  scroller: HTMLElement,
  layer: HTMLElement,
  shield: HTMLElement,
  options: NavigatorPinsOptions,
): NavigatorPins {
  // The list's own window (a test DOM may lack the observers; the window's
  // resize still counts).
  const view = scroller.ownerDocument.defaultView ?? window;
  let measure: Measure | null = null;
  let last: PinLayout | null = null;
  let mask = "";
  let frameQueued = 0;
  const shown = new Set<HTMLElement>();
  const written = new WeakMap<HTMLElement, string>();
  let shieldState = "";
  const covered = new Set<HTMLElement>();
  const cards = new Map<string, HTMLElement>();
  const parts = new WeakMap<HTMLElement, CardParts>();
  /** The look's card corner (`--nav-pin-radius`, resolved). */
  let pinRadius = "0px";
  const shieldTop = shield.ownerDocument.createElement("div");
  const shieldBottom = shield.ownerDocument.createElement("div");
  shieldTop.className = "mobile-nav-pin-shield-zone";
  shieldBottom.className = "mobile-nav-pin-shield-zone";
  // A finger on the bottom stack slides the projects, never the list.
  shieldBottom.dataset.edge = "bottom";
  shield.append(shieldTop, shieldBottom);
  // The wheel's copies of the cards, above the stacks (appended before the
  // layer is observed, so it costs no re-measure).
  const wheelLayer = layer.ownerDocument.createElement("div");
  wheelLayer.className = "mobile-nav-wheel";
  layer.append(wheelLayer);
  /** The slide in progress, or folding back once the finger has lifted. */
  let wheel: Wheel | null = null;
  /** How far the list has drawn back for the wheel (0..1), eased over time. */
  const veil = { from: 0, to: 0, at: 0, ms: 0 };
  const veilAt = (now: number) => {
    const t = veil.ms > 0 ? clamp01((now - veil.at) / veil.ms) : 1;
    return veil.from + (veil.to - veil.from) * easeOut(t);
  };
  const veilTo = (to: number, ms: number, now: number) => {
    veil.from = veilAt(now);
    veil.to = to;
    veil.at = now;
    veil.ms = ms;
  };
  // The list carries `data-pins` from its owner's render (MobileNavigator),
  // not from here: set after the list had its first style, the attribute
  // restyled every row of it once more on each opening.

  function readMeasure(): Measure | null {
    const sections = [...scroller.querySelectorAll<HTMLElement>(SECTION)];
    const head = sections[0]?.querySelector<HTMLElement>(":scope > .mobile-nav-project-head");
    if (!head) return null;
    const style = view.getComputedStyle(scroller);
    const height = scroller.clientHeight;
    // The header opens the section's content box. Its offsetTop would carry
    // its own sticky displacement once the list has scrolled.
    const sectionStyle = view.getComputedStyle(sections[0]!);
    const pad = (Number.parseFloat(sectionStyle.paddingTop) || 0) + (Number.parseFloat(sectionStyle.borderTopWidth) || 0);
    const padEnd = (Number.parseFloat(sectionStyle.paddingBottom) || 0) + (Number.parseFloat(sectionStyle.borderBottomWidth) || 0);
    const row = head.offsetHeight;
    // A card is a closed project, and a stack steps by the list's own pitch.
    const card = pad + row + padEnd;
    let gap = Number.parseFloat(sectionStyle.marginBottom) || 0;
    if (sections.length > 1) {
      gap = Math.max(0, sections[1]!.getBoundingClientRect().top - sections[0]!.getBoundingClientRect().bottom);
    }
    const slot = card + gap;
    const floor = height - (Number.parseFloat(style.paddingBottom) || 0) + 8;
    const box = scroller.getBoundingClientRect();
    const inset = sections.map((section) => {
      const rect = section.getBoundingClientRect();
      return { left: rect.left - box.left, right: box.right - rect.right };
    });
    // Only a look that draws its sections as islands says so; a plain
    // section may still carry a radius it never paints.
    const layerStyle = view.getComputedStyle(layer);
    const islands = Number.parseFloat(layerStyle.getPropertyValue("--nav-pin-islands")) > 0;
    const fade = Number.parseFloat(layerStyle.getPropertyValue("--nav-pin-fade")) || 0;
    pinRadius = layerStyle.getPropertyValue("--nav-pin-radius").trim() || "0px";
    const radii = sections.map((section) => {
      if (!islands) return 0;
      const own = view.getComputedStyle(section);
      return Math.min(Number.parseFloat(own.borderBottomLeftRadius) || 0, Number.parseFloat(own.borderBottomRightRadius) || 0);
    });
    // A sticky header's `top` counts from inside the list's top padding; the
    // cards count from the list's edge.
    const listPad = Number.parseFloat(style.paddingTop) || 0;
    const scrollerTop = scroller.offsetTop;
    const scrollerLeft = scroller.offsetLeft;
    const scrollerWidth = scroller.clientWidth;
    // Every read is above, every write below: a write between two reads made
    // each read restyle the list again (a whole-list pass per read on an old
    // phone). The dock line goes on the header itself, which is what sticks;
    // set on the section it was inherited by every chat row under it.
    rememberedDock = { slot, offset: pad - listPad, max: options.max };
    const heads = sections.map((section, index) => {
      const top = px(pinDockLine(index, options.max, slot) + pad - listPad);
      const sectionHead = section.querySelector<HTMLElement>(":scope > .mobile-nav-project-head");
      if (sectionHead && sectionHead.style.getPropertyValue("--nav-pin-top") !== top) sectionHead.style.setProperty("--nav-pin-top", top);
      return sectionHead;
    });
    // The layer sits exactly over the list's box.
    layer.style.top = px(scrollerTop);
    layer.style.left = px(scrollerLeft);
    layer.style.width = px(scrollerWidth);
    layer.style.height = px(height);
    layer.style.setProperty("--nav-pin-pad", px(pad));
    layer.style.setProperty("--nav-pin-row", px(row));
    cards.clear();
    for (const card of layer.querySelectorAll<HTMLElement>("[data-pin-id]")) {
      cards.set(card.dataset.pinId!, card);
      written.delete(card);
    }
    return {
      sections,
      heads,
      ids: sections.map((section) => section.dataset.projectId!),
      metrics: { card, slot, height, floor },
      inset,
      width: box.width,
      rtl: style.direction === "rtl",
      radii,
      gap,
      fade,
    };
  }

  /** Puts a card of project `index` at `top`, drawn at `scale`: smaller, it
   *  is laid out wider from its start edge by as much, so it still spans its
   *  row (its marks stay in the list's column, its "+k" at the row's end).
   *  Only the card's own properties: a custom property set here would
   *  restyle its whole subtree, several times the cost of a transform. */
  function frameCard(card: HTMLElement, m: Measure, index: number, top: number, scale: number, opacity: number, depth: number) {
    const inset = m.inset[index]!;
    const extra = scale < 1 ? (m.width - inset.left - inset.right) * (1 / scale - 1) : 0;
    card.style.left = px(m.rtl ? inset.left - extra : inset.left);
    card.style.right = px(m.rtl ? inset.right : inset.right - extra);
    card.style.transform = cardTransform(top, scale);
    card.style.opacity = String(Math.round(opacity * 1000) / 1000);
    card.style.zIndex = String(20 - Math.ceil(depth));
  }

  /** The parts of a card the driver writes to (React keeps them in place). */
  function partsOf(card: HTMLElement): CardParts {
    const have = parts.get(card);
    if (have && have.head?.parentElement === card) return have;
    const found: CardParts = {
      head: card.querySelector<HTMLElement>(":scope > .mobile-nav-pin-head"),
      actions: card.querySelector<HTMLElement>(".mobile-nav-project-actions"),
      more: card.querySelector<HTMLElement>(".mobile-nav-pin-more"),
    };
    parts.set(card, found);
    return found;
  }

  /** How a card's depth, actions and open end show, written on the parts
   *  that draw them (see `frameCard` on why not as custom properties). */
  function shade(card: HTMLElement, depth: number, actions: number, open: number) {
    const { head, actions: tools, more } = partsOf(card);
    setStyle(head, "opacity", quiet(depth));
    setStyle(tools, "opacity", amount(actions));
    setStyle(more, "opacity", amount(1 - actions));
    // An open project's card squares its bottom corners onto its body.
    const corner = open <= 0 ? "" : open >= 1 ? "0px" : `calc(${pinRadius} * ${amount(1 - open)})`;
    setStyle(card, "border-end-start-radius", corner);
    setStyle(card, "border-end-end-radius", corner);
  }

  function place(card: HTMLElement, pin: PinCard, m: Measure, opacity: number) {
    const inset = m.inset[pin.index]!;
    // At rest nothing changes between scroll events: write only what moved.
    const signature = `${pin.role}|${pin.top.toFixed(2)}|${pin.height.toFixed(2)}|${pin.scale.toFixed(4)}|${pin.depth.toFixed(3)}|${pin.actions.toFixed(3)}|${pin.open.toFixed(3)}|${opacity.toFixed(3)}|${pin.more}|${inset.left}|${inset.right}|${m.width}`;
    if (written.get(card) === signature) return;
    written.set(card, signature);
    card.dataset.pinRole = pin.role;
    frameCard(card, m, pin.index, pin.top, pin.scale, opacity, pin.depth);
    card.style.height = px(pin.height);
    shade(card, pin.depth, pin.actions, pin.open);
    const { more } = partsOf(card);
    if (more) {
      const text = pin.more > 0 ? `+${pin.more}` : "";
      if (more.textContent !== text) more.textContent = text;
      more.hidden = pin.more <= 0;
      // On a smaller deck card it keeps its own size, a clear target.
      setStyle(more, "scale", pin.more > 0 && pin.scale < 1 ? (1 / pin.scale).toFixed(4) : "");
    }
  }

  function boxesOf(m: Measure, box: DOMRect) {
    return m.sections.map((section) => {
      const rect = section.getBoundingClientRect();
      return { top: rect.top - box.top, bottom: rect.bottom - box.top };
    });
  }

  function frame() {
    if (!measure) measure = readMeasure();
    const m = measure;
    if (!m) return clear();
    const time = clock();
    const box = scroller.getBoundingClientRect();
    const boxes = boxesOf(m, box);
    const layout = layoutPins(boxes, m.metrics, options.max);
    last = layout;
    // While the wheel stands over the bottom stack, the stack's own cards
    // wait under it; folding away, they come back as it fades.
    const under = wheel ? wheelCover(wheel, time) : 0;
    const now = new Set<HTMLElement>();
    const hide = new Set<HTMLElement>();
    for (const pin of layout.cards) {
      const card = cards.get(m.ids[pin.index]!);
      if (!card || pin.opacity <= 0) continue;
      place(card, pin, m, pin.role === "below" ? pin.opacity * (1 - under) : pin.opacity);
      now.add(card);
      const head = m.heads[pin.index];
      if (head) hide.add(head);
    }
    for (const card of shown) if (!now.has(card)) card.classList.remove("is-on");
    for (const card of now) if (!shown.has(card)) card.classList.add("is-on");
    shown.clear();
    for (const card of now) shown.add(card);
    // Written in the same frame as the cards, so a header shows again exactly
    // when its card leaves.
    coverHeads(hide);

    // Mask the list under both stacks (a soft edge where the look asks). An
    // island cut short above the bottom stack ends in round corners: the
    // straight cut stops a radius higher, and more layers draw the strip
    // between the corners, the corners themselves and the margins beside
    // them (the island's own shadow). The strip overlaps the corners by 1px
    // and the cut runs 1px into them, so no hairline seam shows between
    // layers; the arc moves less than a tenth of a pixel there.
    const height = m.metrics.height;
    const topCut = layout.topCut;
    const end = pinListEnd(boxes, layout, m.gap, m.radii);
    const bottomCut = end.cut;
    // The wheel draws the list back past its own top (the card fading in
    // over there included), with a softer edge.
    const veiled = wheel ? veilAt(time) : 0;
    let listCut = bottomCut;
    let edge = m.fade;
    if (wheel && veiled > 0) {
      const reach = Math.max(topCut, wheel.line - wheelReach(WHEEL_ABOVE + 1, m.metrics.slot));
      listCut = bottomCut + Math.min(0, reach - bottomCut) * veiled;
      edge = m.fade + (WHEEL_FADE - m.fade) * veiled;
    }
    let next: MaskLayers | null = null;
    if (topCut > 0 || listCut < height) {
      const r = veiled > 0 ? 0 : end.radius;
      const fadeTop = topCut > 0 ? m.fade : 0;
      // Drawn back near the top stack, the edge never runs past it.
      const room = veiled > 0 ? Math.max(0, listCut - topCut - fadeTop) : edge;
      const fadeBottom = listCut < height && r <= 0 ? Math.min(edge, room) : 0;
      const stop = listCut - r;
      const seam = r > 1 ? 1 : 0;
      next = {
        image: [`linear-gradient(to bottom, transparent ${px(topCut)}, #000 ${px(topCut + fadeTop)}, #000 ${px(stop - fadeBottom + seam)}, transparent ${px(stop + seam)})`],
        position: ["0 0"],
        size: ["100% 100%"],
      };
      if (r > 0) {
        const inset = m.inset[end.index]!;
        const left = inset.left;
        const right = box.width - inset.right;
        const corner = (at: string) => `radial-gradient(circle ${px(r)} at ${at}, #000 ${px(Math.max(0, r - .75))}, transparent ${px(r)})`;
        const solid = "linear-gradient(#000, #000)";
        next.image.push(solid, corner("100% 0"), corner("0 0"), solid, solid);
        next.position.push(
          `${px(left + r - seam)} ${px(stop)}`,
          `${px(left)} ${px(stop)}`,
          `${px(right - r)} ${px(stop)}`,
          `0 ${px(stop)}`,
          `${px(right)} ${px(stop)}`,
        );
        next.size.push(
          `${px(Math.max(0, right - left - 2 * r + 2 * seam))} ${px(r)}`,
          `${px(r)} ${px(r)}`,
          `${px(r)} ${px(r)}`,
          `${px(Math.max(0, left))} ${px(r)}`,
          `${px(Math.max(0, box.width - right))} ${px(r)}`,
        );
      }
    }
    const key = next ? `${next.image.join(",")}|${next.position.join(",")}|${next.size.join(",")}` : "none";
    if (key !== mask) {
      mask = key;
      setMask(next);
    }

    // The shield covers the cards above the pinned header and the whole
    // bottom stack. The pinned header's own card lies over the live header
    // (it sticks on the same line and leaves with its section's end), whose
    // buttons take the taps while the card shows them; once they have given
    // way to "+k" the card is a card like the others.
    const current = layout.cards.find((pin) => pin.role === "current");
    const guardTop = current ? (current.actions >= .5 ? Math.max(0, current.top) : layout.topCut) : 0;
    const offset = shield.getBoundingClientRect().top - box.top;
    const state = `${offset}|${guardTop}|${bottomCut}|${height}`;
    if (state !== shieldState) {
      shieldState = state;
      shieldTop.style.transform = `translate3d(0, ${px(-offset)}, 0)`;
      shieldTop.style.height = px(guardTop);
      shieldBottom.style.transform = `translate3d(0, ${px(bottomCut - offset)}, 0)`;
      shieldBottom.style.height = px(Math.max(0, height - bottomCut));
    }

    if (wheel) {
      drawWheel(wheel, m, layout, time);
      // Easing in or folding: draw the next frame too.
      if (wheel && (wheel.fold || time < veil.at + veil.ms)) schedule();
    }
  }

  /** How much of the bottom stack the wheel hides (1 = all of it). */
  function wheelCover(w: Wheel, time: number): number {
    const fold = w.fold;
    if (!fold) return 1;
    const p = fold.ms > 0 ? clamp01((time - fold.at) / fold.ms) : 1;
    // Home, the wheel ends exactly on the stack: they swap at the end.
    if (fold.mode === "home") return p >= 1 ? 0 : 1;
    return 1 - easeOut(p);
  }

  /** The wheel's copy of the card at `index`, made on first sight. */
  function cloneFor(w: Wheel, m: Measure, index: number): HTMLElement | null {
    const have = w.clones.get(index);
    if (have) return have;
    const source = cards.get(m.ids[index]!);
    if (!source) return null;
    const clone = source.cloneNode(true) as HTMLElement;
    clone.removeAttribute("data-pin-id");
    clone.classList.remove("is-on");
    clone.dataset.pinRole = "wheel";
    clone.querySelector<HTMLElement>(".mobile-nav-pin-more")?.setAttribute("hidden", "");
    clone.style.height = px(m.metrics.card);
    // A plain closed project: no actions, no open end.
    shade(clone, 0, 0, 0);
    wheelLayer.append(clone);
    w.clones.set(index, clone);
    return clone;
  }

  function drawWheel(w: Wheel, m: Measure, layout: PinLayout, time: number) {
    const count = m.ids.length;
    let focus = wheelFocus(w.raw, count);
    let alpha = 1;
    const fold = w.fold;
    if (fold) {
      const p = fold.ms > 0 ? clamp01((time - fold.at) / fold.ms) : 1;
      if (p >= 1) return endWheel();
      if (fold.mode === "home") focus = fold.from + (w.start - fold.from) * easeOut(p);
      else alpha = 1 - easeOut(p);
    }
    const veiled = veilAt(time);
    const on = new Set<HTMLElement>();
    for (const pin of layoutWheel(count, focus, w, m.metrics, WHEEL_ABOVE, layout.topCut)) {
      // The cards above the stack's line come up with the list drawing back.
      const rise = clamp01(focus - pin.index);
      const opacity = pin.opacity * alpha * (1 + (veiled - 1) * rise);
      if (opacity <= .002) continue;
      const clone = cloneFor(w, m, pin.index);
      if (!clone) continue;
      const signature = `${pin.top.toFixed(2)}|${pin.scale.toFixed(4)}|${pin.depth.toFixed(3)}|${opacity.toFixed(3)}`;
      if (written.get(clone) !== signature) {
        written.set(clone, signature);
        frameCard(clone, m, pin.index, pin.top, pin.scale, opacity, pin.depth);
        shade(clone, pin.depth, 0, 0);
      }
      on.add(clone);
    }
    for (const clone of w.clones.values()) {
      const visible = on.has(clone);
      if (clone.classList.contains("is-on") !== visible) clone.classList.toggle("is-on", visible);
    }
  }

  /** Takes the wheel away at once; the stack under it shows as it is. */
  function endWheel() {
    if (!wheel) return;
    wheel = null;
    wheelLayer.replaceChildren();
    veil.from = veil.to = 0;
    veil.ms = 0;
    schedule();
  }

  function setMask(layers: MaskLayers | null) {
    for (const prefix of ["-webkit-", ""]) {
      if (!layers) {
        for (const part of MASK_PARTS) scroller.style.removeProperty(`${prefix}mask-${part}`);
        continue;
      }
      scroller.style.setProperty(`${prefix}mask-image`, layers.image.join(", "));
      scroller.style.setProperty(`${prefix}mask-position`, layers.position.join(", "));
      scroller.style.setProperty(`${prefix}mask-size`, layers.size.join(", "));
      scroller.style.setProperty(`${prefix}mask-repeat`, "no-repeat");
    }
  }

  /** Hides exactly these headers (their cards stand for them); written only
   *  where it changes. */
  function coverHeads(next: ReadonlySet<HTMLElement>) {
    for (const head of covered) if (!next.has(head)) head.removeAttribute("data-pin-covered");
    for (const head of next) if (!covered.has(head)) head.setAttribute("data-pin-covered", "");
    covered.clear();
    for (const head of next) covered.add(head);
  }

  function clear() {
    if (wheel) {
      wheel = null;
      wheelLayer.replaceChildren();
      veil.from = veil.to = veil.ms = 0;
    }
    for (const card of shown) card.classList.remove("is-on");
    shown.clear();
    coverHeads(new Set());
    last = null;
    if (mask !== "none" && mask !== "") setMask(null);
    mask = "";
    shieldTop.style.height = "0px";
    shieldBottom.style.height = "0px";
    shieldState = "";
  }

  // A scroll event draws at once; the queued frame still owns its handle.
  const tick = () => {
    frameQueued = 0;
    frame();
  };
  const schedule = () => {
    if (!frameQueued) frameQueued = view.requestAnimationFrame(tick);
  };
  const clock = () => view.performance?.now() ?? Date.now();
  /** The project in focus on the wheel, as a whole index. */
  const focusIndex = (w: Wheel, count: number) => Math.round(Math.min(count - 1, Math.max(0, wheelFocus(w.raw, count))));
  const remeasure = () => {
    measure = null;
    schedule();
  };
  // Scrolling is drawn in the same frame as its event; layout changes are
  // re-measured on the next frame.
  const onScroll = () => frame();
  scroller.addEventListener("scroll", onScroll, { passive: true });
  const resize = view.ResizeObserver ? new view.ResizeObserver(remeasure) : null;
  resize?.observe(scroller);
  view.addEventListener("resize", remeasure);
  let watched = new Set<Element>();
  const watchSections = () => {
    const now = new Set<Element>(scroller.querySelectorAll(SECTION));
    for (const section of watched) if (!now.has(section)) resize?.unobserve(section);
    for (const section of now) if (!watched.has(section)) resize?.observe(section);
    watched = now;
  };
  watchSections();
  const mutations = view.MutationObserver ? new view.MutationObserver(() => {
    watchSections();
    remeasure();
  }) : null;
  mutations?.observe(scroller, { childList: true });
  mutations?.observe(layer, { childList: true });
  schedule();

  return {
    targetFor(section) {
      const m = measure ?? readMeasure();
      const index = m ? m.sections.indexOf(section) : -1;
      const line = m && index >= 0 ? pinDockLine(index, options.max, m.metrics.slot) : 0;
      const top = section.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      return Math.min(max, Math.max(0, scroller.scrollTop + top - line));
    },
    dockFor(section) {
      const m = measure ?? readMeasure();
      const index = m ? m.sections.indexOf(section) : -1;
      return m && index >= 0 ? pinDockLine(index, options.max, m.metrics.slot) : 0;
    },
    alignIfPinned(projectId) {
      const m = measure;
      if (!m || !last || last.current < 0 || m.ids[last.current] !== projectId) return;
      const section = m.sections[last.current]!;
      const line = pinDockLine(last.current, options.max, m.metrics.slot);
      const top = section.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      if (top < line) scroller.scrollTop += top - line;
    },
    cardAt(clientY) {
      const m = measure;
      if (!m || !last) return null;
      const y = clientY - scroller.getBoundingClientRect().top;
      let hit: PinCard | null = null;
      for (const pin of last.cards) {
        if (pin.opacity <= 0 || y < pin.top || y > pin.top + pin.height * pin.scale) continue;
        // Overlapping (only ever mid-step): the front card wins.
        if (!hit || pin.depth < hit.depth) hit = pin;
      }
      return hit ? m.ids[hit.index] ?? null : null;
    },
    edgeAt(clientY) {
      if (!last) return null;
      const y = clientY - scroller.getBoundingClientRect().top;
      if (y < last.topCut) return "top";
      if (y >= last.bottomCut && last.cards.some((pin) => pin.role === "below")) return "bottom";
      return null;
    },
    moreAt(clientX, clientY) {
      const m = measure;
      if (!m || !last) return null;
      for (const pin of last.cards) {
        // A badge shows where the header's actions have gone.
        if (pin.more <= 0 || pin.actions >= .5 || pin.opacity < .5) continue;
        const badge = cards.get(m.ids[pin.index]!)?.querySelector<HTMLElement>(".mobile-nav-pin-more");
        if (!badge || badge.hidden) continue;
        const rect = badge.getBoundingClientRect();
        // A finger's reach: at least a tap target round the pill.
        const reachX = Math.max(rect.width, 44) / 2;
        const reachY = Math.max(rect.height, 44) / 2;
        const x = rect.left + rect.width / 2;
        const y = rect.top + rect.height / 2;
        if (Math.abs(clientX - x) <= reachX && Math.abs(clientY - y) <= reachY) return pin.role === "below" ? "bottom" : "top";
      }
      return null;
    },
    inView() {
      const m = measure ?? readMeasure();
      if (!m) return null;
      if (last && last.current >= 0) return m.ids[last.current] ?? null;
      const box = scroller.getBoundingClientRect();
      const index = boxesOf(m, box).findIndex((section) => section.bottom > (last?.topCut ?? 0));
      return index >= 0 ? m.ids[index] ?? null : null;
    },
    slideStart(clientY, time) {
      if (wheel && !wheel.fold) return true;
      const m = measure;
      const deck = last?.deck;
      if (!m || !deck) return false;
      // A fold still running gives way to the new slide.
      if (wheel) endWheel();
      const start = deck.front + deck.reach;
      wheel = { raw: start, start, y: clientY, at: time, speed: 0, line: deck.line, shown: deck.shown, clones: new Map(), fold: null };
      veilTo(1, motionDurationMs("--motion-normal"), clock());
      schedule();
      return true;
    },
    slideMove(clientY, time) {
      const w = wheel;
      const m = measure;
      if (!w || w.fold || !m) return null;
      const dy = clientY - w.y;
      const dt = Math.max(1, time - w.at);
      w.speed = w.speed * .5 + (Math.abs(dy) / dt) * .5;
      w.y = clientY;
      w.at = time;
      const count = m.ids.length;
      // Past an end the wheel only gives a little, and turns back at once.
      w.raw = Math.min(count + 1, Math.max(-2, w.raw + wheelTurn(dy, w.speed, m.metrics.slot)));
      schedule();
      return m.ids[focusIndex(w, count)] ?? null;
    },
    slideEnd(commit) {
      const w = wheel;
      const m = measure;
      if (!w || w.fold) return null;
      const count = m?.ids.length ?? 0;
      const target = focusIndex(w, count);
      const away = commit && !!m && count > 0 && target !== Math.round(w.start);
      const time = clock();
      const ms = motionDurationMs("--motion-normal");
      w.fold = { mode: away ? "away" : "home", from: wheelFocus(w.raw, count), at: time, ms };
      veilTo(0, ms, time);
      schedule();
      return away ? m!.ids[target] ?? null : null;
    },
    refresh: remeasure,
    detach() {
      if (frameQueued) view.cancelAnimationFrame(frameQueued);
      frameQueued = 0;
      scroller.removeEventListener("scroll", onScroll);
      resize?.disconnect();
      view.removeEventListener("resize", remeasure);
      mutations?.disconnect();
      clear();
      shieldTop.remove();
      shieldBottom.remove();
      wheelLayer.remove();
      for (const section of scroller.querySelectorAll<HTMLElement>(SECTION)) {
        section.querySelector<HTMLElement>(":scope > .mobile-nav-project-head")?.style.removeProperty("--nav-pin-top");
      }
      for (const card of layer.querySelectorAll<HTMLElement>("[data-pin-id]")) card.classList.remove("is-on");
    },
  };
}
