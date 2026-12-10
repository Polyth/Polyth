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
 * scroll event of the same frame. Every card has one size (a closed project);
 * nothing folds or scales.
 *
 * The list scrolls natively; the cards and the mask follow it from a scroll
 * event, a frame or more late (on a phone saving battery the page draws at
 * half rate). A real header its card stands for is therefore hidden
 * (`data-pin-covered`): in step it lies under its card or the mask anyway,
 * and in the late frames the stale mask no longer shows a second, clipped
 * copy of the header beside its card. */

import {
  layoutPins,
  pinDockLine,
  pinListEnd,
  type PinCard,
  type PinLayout,
  type PinMetrics,
} from "./navigatorPinLayout.ts";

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
  const shieldTop = shield.ownerDocument.createElement("div");
  const shieldBottom = shield.ownerDocument.createElement("div");
  shieldTop.className = "mobile-nav-pin-shield-zone";
  shieldBottom.className = "mobile-nav-pin-shield-zone";
  shield.append(shieldTop, shieldBottom);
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
      radii,
      gap,
      fade,
    };
  }

  function place(card: HTMLElement, pin: PinCard, m: Measure) {
    const inset = m.inset[pin.index]!;
    // At rest nothing changes between scroll events: write only what moved.
    const signature = `${pin.role}|${pin.top.toFixed(2)}|${pin.height.toFixed(2)}|${pin.depth.toFixed(3)}|${pin.actions.toFixed(3)}|${pin.open.toFixed(3)}|${pin.opacity}|${pin.more}|${inset.left}|${inset.right}`;
    if (written.get(card) === signature) return;
    written.set(card, signature);
    card.dataset.pinRole = pin.role;
    card.style.left = px(inset.left);
    card.style.right = px(inset.right);
    card.style.transform = `translate3d(0, ${px(pin.top)}, 0)`;
    card.style.height = px(pin.height);
    card.style.opacity = String(pin.opacity);
    card.style.zIndex = String(20 - Math.ceil(pin.depth));
    card.style.setProperty("--pin-depth", pin.depth.toFixed(3));
    card.style.setProperty("--pin-actions", pin.actions.toFixed(3));
    card.style.setProperty("--pin-open", pin.open.toFixed(3));
    const more = card.querySelector<HTMLElement>(".mobile-nav-pin-more");
    if (more) {
      const text = pin.more > 0 ? `+${pin.more}` : "";
      if (more.textContent !== text) more.textContent = text;
      more.hidden = pin.more <= 0;
    }
  }

  function boxesOf(m: Measure, box: DOMRect) {
    return m.sections.map((section) => {
      const rect = section.getBoundingClientRect();
      return { top: rect.top - box.top, bottom: rect.bottom - box.top };
    });
  }

  function frame() {
    frameQueued = 0;
    if (!measure) measure = readMeasure();
    const m = measure;
    if (!m) return clear();
    const box = scroller.getBoundingClientRect();
    const boxes = boxesOf(m, box);
    const layout = layoutPins(boxes, m.metrics, options.max);
    last = layout;
    const now = new Set<HTMLElement>();
    const hide = new Set<HTMLElement>();
    for (const pin of layout.cards) {
      const card = cards.get(m.ids[pin.index]!);
      if (!card || pin.opacity <= 0) continue;
      place(card, pin, m);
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
    let next: MaskLayers | null = null;
    if (topCut > 0 || bottomCut < height) {
      const r = end.radius;
      const fadeTop = topCut > 0 ? m.fade : 0;
      const fadeBottom = bottomCut < height && r <= 0 ? m.fade : 0;
      const stop = bottomCut - r;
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

  const schedule = () => {
    if (!frameQueued) frameQueued = view.requestAnimationFrame(frame);
  };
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
        if (pin.opacity <= 0 || y < pin.top || y > pin.top + pin.height) continue;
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
    refresh: remeasure,
    detach() {
      if (frameQueued) view.cancelAnimationFrame(frameQueued);
      scroller.removeEventListener("scroll", onScroll);
      resize?.disconnect();
      view.removeEventListener("resize", remeasure);
      mutations?.disconnect();
      clear();
      shieldTop.remove();
      shieldBottom.remove();
      for (const section of scroller.querySelectorAll<HTMLElement>(SECTION)) {
        section.querySelector<HTMLElement>(":scope > .mobile-nav-project-head")?.style.removeProperty("--nav-pin-top");
      }
      for (const card of layer.querySelectorAll<HTMLElement>("[data-pin-id]")) card.classList.remove("is-on");
    },
  };
}
