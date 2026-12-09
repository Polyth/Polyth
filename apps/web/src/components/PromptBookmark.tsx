import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type FocusEvent, type KeyboardEvent, type PointerEvent, type RefObject } from "react";
import { tr } from "../i18n/index.ts";
import {
  promptBookmarkFromOffset,
  usePromptBookmarkPosition,
  writePromptBookmarkPosition,
  type PromptBookmarkBox,
  type PromptBookmarkPosition,
} from "../promptBookmarkPosition.ts";
import {
  followScrollIntent,
  promptDockWidth,
  promptReveal,
  promptRowBoxes,
  scrollIntent,
  SURFACE_AFTER_REST_MS,
  surfaceScrollIntent,
  type PromptReveal,
  type ScrollIntent,
} from "../promptBookmarkReveal.ts";
import { promptRailInset, promptRowLabel, RAIL_EDGE_GAP, RAIL_PANEL_ROWS } from "../promptRail.ts";
import type { ReadingPosition } from "../conversationPassage.ts";
import { motionIsReduced } from "../motionPresence.ts";
import { timelineVisibleArea } from "../timelineVisibleArea.ts";
import { useSessionPrompts } from "../useSessionPrompts.ts";
import { useTimelineProjectId } from "../timelineSession.ts";
import { PROMPT_TABS_SLOT, PROMPTS_TAB_ID, readPromptTabChoice, usePromptTabContent, usePromptTabs, writePromptTabChoice } from "./promptTabs.ts";
import { SlotBoundary } from "./slots/SlotHost.ts";
import { BookmarkIcon } from "./ui/icons.ts";
import { IconButton, Popover, Spinner, Tabs } from "./ui/index.ts";

export interface PromptBookmarkTarget {
  id: string;
  preview: string;
  seq?: number;
}

/** `island` follows the prompts; `movable` is the legacy bookmark, always on
 * screen and dragged anywhere (Settings → Chat → Movable bookmark). */
export type PromptBookmarkMode = "island" | "movable";

const NO_PROMPT_ABOVE: PromptReveal = { index: -1, away: false };

/** The island unfolding into the history, and folding back. The fold is the
 * Popover's exit ghost (styles.css `prompt-island-fold`, same length). */
const UNFOLD_MS = 460;
const FOLD_MS = 340;
const UNFOLD_EASE = "cubic-bezier(0.32, 0.72, 0, 1)";
/** How far past its own edges the open history is unclipped, for its shadow. */
const SHADOW_ROOM_PX = 32;
/** The other bubbles open out around the island's own one after another,
 * outward from it: from this far toward it, at this size. */
const SPREAD_STAGGER_MS = 22;
const SPREAD_PX = 14;
const SPREAD_SCALE = 0.94;

/** Pointer travel, in CSS px, before a press becomes a drag: a slightly
 * sloppy tap must still open the history. */
const DRAG_THRESHOLD_PX = 6;
/** Distance of one Shift+Arrow nudge, the non-drag way to move the bookmark. */
const KEY_STEP_PX = 16;
const KEY_DIRECTIONS: Record<string, { x: number; y: number }> = {
  ArrowLeft: { x: -1, y: 0 },
  ArrowRight: { x: 1, y: 0 },
  ArrowUp: { x: 0, y: -1 },
  ArrowDown: { x: 0, y: 1 },
};

/** One press-to-release gesture, measured once at pointer-down. */
interface Drag {
  pointerId: number;
  startX: number;
  startY: number;
  /** Where inside the control the press landed, so it does not jump under the finger. */
  grabX: number;
  grabY: number;
  area: DOMRect;
  size: PromptBookmarkBox;
  rtl: boolean;
  from: PromptBookmarkPosition;
  moved: boolean;
}

/** Where the island rests: as wide as the bubble it stands in for (capped)
 * and on that bubble's inline-end edge, in px from the free area's edge. */
interface Dock {
  width: number;
  end: number;
}

/** The island's rect inside the open history: the history's first frame is
 * clipped to it, in the island's own corner (the floating islands' role, never
 * past a capsule), and lifted onto it, and its fold lands back on it. */
function seedOf(surface: HTMLElement, island: HTMLElement) {
  const s = surface.getBoundingClientRect();
  const i = island.getBoundingClientRect();
  const right = s.right - i.right;
  const left = i.left - s.left;
  const bottom = s.height - i.height;
  const corner = Number.parseFloat(getComputedStyle(island).borderTopLeftRadius);
  const round = Math.min(i.height / 2, Number.isFinite(corner) ? corner : i.height / 2);
  return {
    dy: i.top - s.top,
    clip: `inset(0px ${right}px ${bottom}px ${left}px round ${round}px)`,
    right,
    width: i.width,
    height: i.height,
  };
}

function writeSeed(surface: HTMLElement, island: HTMLElement): ReturnType<typeof seedOf> {
  const seed = seedOf(surface, island);
  surface.style.setProperty("--prompt-island-seed-dy", `${seed.dy}px`);
  surface.style.setProperty("--prompt-island-seed-clip", seed.clip);
  surface.style.setProperty("--prompt-island-seed-right", `${seed.right}px`);
  surface.style.setProperty("--prompt-island-seed-w", `${seed.width}px`);
  surface.style.setProperty("--prompt-island-seed-h", `${seed.height}px`);
  return seed;
}

interface PourRow {
  row: HTMLElement;
  /** The row's own move onto its start, and its size there. */
  x: number;
  y: number;
  scale: number;
  /** Rows between it and the island's own bubble. */
  distance: number;
}

/** Where each bubble of the open history sets off from (unfolding) or lands
 * (folding back): the island's own bubble exactly on the island, the others
 * a little way toward it, smaller, so they open out around it like an
 * accordion and never cross. The history rides its own lift `dy` meanwhile,
 * so the own bubble's move leaves that out. The island's face travels the
 * other way, onto its bubble: `face` is that move and the size it ends at. */
function pourPaths(surface: HTMLElement, island: DOMRect, dy: number) {
  const centre = (r: DOMRect) => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
  const from = centre(island);
  const rows = [...surface.querySelectorAll<HTMLElement>(".prompt-island-row")];
  const anchor = rows.findIndex((row) => row.hasAttribute("data-here"));
  const pivot = anchor >= 0 ? anchor : rows.findIndex((row) => row.hasAttribute("data-focus"));
  const paths: PourRow[] = rows.map((row, index) => {
    if (index !== anchor) {
      const toward = pivot >= 0 ? Math.sign(pivot - index) : -1;
      return {
        row,
        x: 0,
        y: toward * SPREAD_PX,
        scale: SPREAD_SCALE,
        distance: pivot >= 0 ? Math.abs(index - pivot) : rows.length - 1 - index,
      };
    }
    const rect = row.getBoundingClientRect();
    const at = centre(rect);
    return {
      row,
      x: from.x - at.x,
      y: from.y - at.y - dy,
      scale: island.width / Math.max(1, rect.width),
      distance: 0,
    };
  });
  const own = anchor >= 0 ? rows[anchor]!.getBoundingClientRect() : null;
  const face = own
    ? { x: centre(own).x - from.x, y: centre(own).y - from.y + dy, scale: own.width / Math.max(1, island.width) }
    : null;
  return { rows: paths, own: anchor >= 0 ? rows[anchor]! : null, face };
}

/** The fold's paths, left on the history for its exit ghost (a copy) to read. */
function writeFoldPaths(surface: HTMLElement, island: DOMRect, dy: number): void {
  const { rows, own, face } = pourPaths(surface, island, dy);
  for (const path of rows) {
    path.row.style.setProperty("--prompt-island-fold-x", `${path.x}px`);
    path.row.style.setProperty("--prompt-island-fold-y", `${path.y}px`);
    path.row.style.setProperty("--prompt-island-fold-scale", String(path.scale));
  }
  const seed = surface.querySelector<HTMLElement>(".prompt-island-seed");
  if (!seed) return;
  seed.toggleAttribute("data-travels", Boolean(own && face));
  if (!face) return;
  seed.style.setProperty("--prompt-island-face-x", `${face.x}px`);
  seed.style.setProperty("--prompt-island-face-y", `${face.y}px`);
  seed.style.setProperty("--prompt-island-face-scale", String(face.scale));
}

/** The history as a few of the prompts' own bubbles, or (legacy) plain rows.
 * At most eight render, regardless of transcript length. `narrow`/`wide` say
 * which side of the rail breakpoint shows it; CSS hides it on the other.
 *
 * Following (`island`), each prompt bubble scrolls on past the top of the
 * reading area, and once it is gone the island surfaces from behind that
 * line as a pill on the bubble's own edge, with the prompt's opening words
 * (styles.css `prompt-island-surface`). It is out while that prompt is gone
 * and the reader is going back up, or has come to rest just after the prompt
 * went; it dives away while the chat scrolls down and when the bubble
 * returns (promptBookmarkReveal.ts). A tap unfolds the island
 * itself into the history, and closing folds the history back into it.
 * Open or focused from the keyboard, it stays. The movable toggle can be
 * dragged anywhere in the conversation viewport; its placement is remembered
 * on this device (see promptBookmarkPosition.ts). */
export default function PromptBookmark({ sessionId, spaceId, revision, prompt, mode = "island", sections = [], scrollerRef, narrow = true, wide = true, onJump, onCancelJump, readingPosition }: {
  sessionId: string | null;
  spaceId?: string;
  revision: string;
  prompt: PromptBookmarkTarget | null;
  mode?: PromptBookmarkMode;
  /** Every loaded prompt, oldest first, including a send still pending. */
  sections?: readonly PromptBookmarkTarget[];
  /** The transcript scroller the island watches. */
  scrollerRef?: RefObject<HTMLElement | null>;
  narrow?: boolean;
  wide?: boolean;
  onJump: (prompt: PromptBookmarkTarget) => Promise<void>;
  onCancelJump: () => void;
  /** What the person is reading, for a package tab offering to save it. */
  readingPosition?: () => ReadingPosition | null;
}) {
  const anchor = useRef<HTMLButtonElement>(null);
  const freeArea = useRef<HTMLDivElement>(null);
  const seedRef = useRef<HTMLDivElement>(null);
  const alive = useRef(true);
  const jumpGeneration = useRef(0);
  const drag = useRef<Drag | null>(null);
  const dragPosition = useRef<PromptBookmarkPosition | null>(null);
  const swallowClick = useRef(false);
  const hintId = useId();
  const [open, setOpen] = useState(false);
  const [folding, setFolding] = useState(false);
  const [landed, setLanded] = useState(false);
  const [offset, setOffset] = useState(0);
  const [jumping, setJumping] = useState<string | null>(null);
  const [jumpError, setJumpError] = useState(false);
  const [live, setLive] = useState<PromptBookmarkPosition | null>(null);
  const saved = usePromptBookmarkPosition();
  const movable = mode === "movable";
  const following = !movable;
  const position = live ?? saved;
  const [reveal, setReveal] = useState<PromptReveal>(NO_PROMPT_ABOVE);
  const [tucked, setTucked] = useState(false);
  const [dock, setDock] = useState<Dock | null>(null);
  const [keyboardFocus, setKeyboardFocus] = useState(false);
  const islandOut = following && ((reveal.away && !tucked) || keyboardFocus || open || folding);
  const shown = movable || islandOut;
  const sectionIds = sections.map((section) => section.id).join("\n");
  // The island fetches the history once it is out, so a tap unfolds the whole
  // list at once instead of growing it mid-unfold (pages are cached per head).
  const history = useSessionPrompts({ sessionId, spaceId, revision, open: open || islandOut });
  const projectId = useTimelineProjectId();
  const packageTabs = usePromptTabs();
  const withContent = usePromptTabContent(sessionId).split(",");
  const shownTabs = packageTabs.filter((tab) => withContent.includes(tab.id));
  const tabbed = shownTabs.length > 0;
  const [tabChoice, setTabChoice] = useState(readPromptTabChoice);
  const activeTab = tabbed
    ? tabChoice === PROMPTS_TAB_ID || shownTabs.some((tab) => tab.id === tabChoice) ? tabChoice : shownTabs[0]!.id
    : PROMPTS_TAB_ID;
  const activePackageTab = shownTabs.find((tab) => tab.id === activeTab);
  const iconLabel = [...shownTabs.map((tab) => tab.label()), tr("messageActions.promptNavigation")].join(", ");
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  // A rail floating over the chat's edge would otherwise lie on the icon and take
  // its clicks. The drag area ends where that chrome starts, and is measured for
  // the same reason as the prompt rail: the chrome changes with the window.
  const [chromeInset, setChromeInset] = useState(0);
  useLayoutEffect(() => {
    const area = freeArea.current;
    const viewport = area?.parentElement;
    if (!area || !viewport) return;
    const shell = area.closest(".app-shell") ?? area.ownerDocument;
    const obstacles = Array.from(shell.querySelectorAll<HTMLElement>(".railbar, .sidebar"));
    const measure = () => {
      const side = getComputedStyle(area).direction === "rtl" ? "left" : "right";
      const inset = promptRailInset(
        viewport.getBoundingClientRect(),
        obstacles.map((element) => element.getBoundingClientRect()),
        side,
      );
      setChromeInset(inset > RAIL_EDGE_GAP ? inset : 0);
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(viewport);
    for (const element of obstacles) observer?.observe(element);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);
  useEffect(() => { setOffset(0); }, [revision]);

  // The island watches the prompt bubbles against the dock line (the top of
  // the reading area, below a floating header) and which way the transcript
  // goes, once a frame at most while it scrolls or resizes. A bubble simply
  // scrolls on past the line; once it is gone its island surfaces there.
  // Scrolling down keeps the island tucked out of the text, but a prompt
  // that has just gone up still surfaces once the reader comes to rest
  // (SURFACE_AFTER_REST_MS) — unless a followed tail growing at the end
  // carried it away, which is the answer streaming in, not a reader pausing.
  const openRef = useRef(false);
  openRef.current = open;
  const awayRef = useRef(false);
  const intentRef = useRef<ScrollIntent>(scrollIntent(0));
  useEffect(() => {
    const scroller = scrollerRef?.current;
    if (movable || !scroller) {
      awayRef.current = false;
      setReveal(NO_PROMPT_ABOVE);
      setTucked(false);
      return;
    }
    const ids = sectionIds === "" ? [] : sectionIds.split("\n");
    intentRef.current = scrollIntent(scroller.scrollTop);
    let frame = 0;
    let rest: ReturnType<typeof setTimeout> | undefined;
    let ownerIndex = -1;
    /** A prompt went up past the line and its island has not surfaced yet. */
    let departed = false;
    /** The last move was a followed tail growing at the end, not the reader. */
    let carried = false;
    let height = scroller.scrollHeight;
    const measure = () => {
      frame = 0;
      const area = freeArea.current;
      const rendered = scroller.querySelector("[data-msg-id], [data-pending-send]") !== null;
      const boxes = rendered ? promptRowBoxes(scroller, ids) : [];
      const next = rendered
        ? promptReveal(boxes, timelineVisibleArea(scroller).top, awayRef.current)
        : NO_PROMPT_ABOVE;
      const column = scroller.clientWidth;
      const areaBox = area?.getBoundingClientRect();
      const rtl = area ? getComputedStyle(area).direction === "rtl" : false;
      const top = scroller.scrollTop;
      const scrollHeight = scroller.scrollHeight;
      const maxTop = scrollHeight - scroller.clientHeight;
      const grew = scrollHeight > height;
      height = scrollHeight;
      if (Math.min(Math.max(0, top), Math.max(0, maxTop)) !== intentRef.current.top) carried = grew && top >= maxTop - 1;
      if (!next.away) departed = false;
      else if (!awayRef.current || next.index !== ownerIndex) departed = true;
      ownerIndex = next.index;
      awayRef.current = next.away;
      setReveal((current) => (current.index === next.index && current.away === next.away ? current : next));
      // Open, the history holds the island; its scroll offset still follows.
      intentRef.current = openRef.current
        ? scrollIntent(top)
        : followScrollIntent(intentRef.current, top, maxTop);
      setTucked(intentRef.current.tucked);
      if (!intentRef.current.tucked) departed = false;
      clearTimeout(rest);
      if (departed && !carried) {
        rest = setTimeout(() => {
          departed = false;
          intentRef.current = surfaceScrollIntent(intentRef.current);
          setTucked(intentRef.current.tucked);
        }, SURFACE_AFTER_REST_MS);
      }
      const box = next.index >= 0 ? boxes[next.index] : null;
      if (box?.width !== undefined && box.left !== undefined && box.right !== undefined && areaBox) {
        const width = promptDockWidth(box.width, column);
        const end = rtl ? box.left - areaBox.left : areaBox.right - box.right;
        setDock((current) => (current && Math.abs(current.width - width) < 0.5 && Math.abs(current.end - end) < 0.5 ? current : { width, end }));
      }
    };
    const schedule = () => { if (frame === 0) frame = requestAnimationFrame(measure); };
    scroller.addEventListener("scroll", schedule, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
    observer?.observe(scroller);
    window.addEventListener("resize", schedule);
    schedule();
    return () => {
      scroller.removeEventListener("scroll", schedule);
      observer?.disconnect();
      window.removeEventListener("resize", schedule);
      if (frame !== 0) cancelAnimationFrame(frame);
      clearTimeout(rest);
    };
  }, [movable, scrollerRef, sectionIds]);
  // Keyboard focus keeps it out, so focus is never dropped from under someone;
  // a tap's focus does not, or the island would linger over a returned prompt.
  const noteFocus = (event: FocusEvent<HTMLElement>) => {
    let visible = true;
    try { visible = event.currentTarget.matches(":focus-visible"); } catch { /* no :focus-visible: treat as keyboard */ }
    setKeyboardFocus(visible);
  };
  const focusHandlers = { onFocus: noteFocus, onBlur: () => setKeyboardFocus(false) };

  // The history pours out of the island: its first painted frame is clipped
  // to the island's rect and lifted onto it, then it grows into place while
  // the island's own bubble grows out of the pill to its place in the list
  // (the island's face riding along and handing over to it) and the other
  // bubbles leave the island after it, outward from it. The frame callback
  // runs once the anchored position has been committed, before paint.
  useLayoutEffect(() => {
    if (!open || movable) return;
    const frame = requestAnimationFrame(() => {
      const surface = seedRef.current?.closest<HTMLElement>(".ui-popover");
      const island = anchor.current;
      const face = seedRef.current;
      if (!surface || !island || !face || motionIsReduced() || typeof surface.animate !== "function") return;
      const seed = writeSeed(surface, island);
      const paths = pourPaths(surface, island.getBoundingClientRect(), seed.dy);
      const radius = Number.parseFloat(getComputedStyle(surface).borderTopLeftRadius) || 0;
      const moving = { duration: UNFOLD_MS, easing: UNFOLD_EASE };
      surface.animate([
        { translate: `0 ${seed.dy}px`, clipPath: seed.clip },
        { translate: "0 0", clipPath: `inset(-${SHADOW_ROOM_PX}px round ${radius + SHADOW_ROOM_PX}px)` },
      ], moving);
      if (paths.face) {
        face.animate([
          { translate: "0 0", scale: "1" },
          { translate: `${paths.face.x}px ${paths.face.y}px`, scale: String(paths.face.scale) },
        ], { ...moving, fill: "forwards" });
      }
      // The face's words go first, so only the pill hands over to the bubble.
      face.querySelector<HTMLElement>(".prompt-island-words")?.animate(
        [{ opacity: 1 }, { opacity: 0 }], { duration: 80, delay: 20, easing: "linear", fill: "both" });
      face.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 120, delay: 90, easing: "linear", fill: "both" });
      for (const path of paths.rows) {
        const own = path.row === paths.own;
        // The others follow once the island's own line has mostly arrived.
        const delay = own ? 0 : 90 + SPREAD_STAGGER_MS * Math.min(Math.max(0, path.distance - 1), 6);
        path.row.animate([
          { translate: `${path.x}px ${path.y}px`, scale: String(path.scale) },
          { translate: "0 0", scale: "1" },
        ], own ? moving : { duration: 340, easing: UNFOLD_EASE, delay, fill: "backwards" });
        path.row.animate([{ opacity: 0 }, { opacity: 1 }], own
          ? { duration: 140, delay: 60, easing: "linear", fill: "backwards" }
          : { duration: 220, delay, easing: "ease-out", fill: "backwards" });
      }
      // Paging, status and package tabs settle in once the bubbles are out.
      for (const extra of surface.querySelectorAll<HTMLElement>(":scope > :not(.prompt-island-seed, .prompt-island-list), .prompt-island-list > :not(.prompt-island-row)")) {
        extra.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 220, delay: 160, easing: "ease-out", fill: "backwards" });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [open, movable]);
  // The island takes over a frame before the fold's last, settled frame
  // ends, without its own fade, so the hand-over never shows a gap.
  useEffect(() => {
    if (!folding) return;
    const timer = setTimeout(() => { setFolding(false); setLanded(true); }, FOLD_MS - 20);
    return () => clearTimeout(timer);
  }, [folding]);
  useEffect(() => {
    if (!landed) return;
    const timer = setTimeout(() => setLanded(false), 60);
    return () => clearTimeout(timer);
  }, [landed]);

  const prompts = history.loaded ? history.prompts : prompt ? [prompt] : [];
  const end = Math.max(0, prompts.length - offset);
  const start = Math.max(0, end - RAIL_PANEL_ROWS);
  const rows = prompts.slice(start, end);
  const chooseTab = (id: string) => {
    setTabChoice(id);
    writePromptTabChoice(id);
  };
  const tabContext = (placement: "tab" | "footer") => ({
    sessionId,
    projectId: projectId ?? null,
    promptTabPlacement: placement,
    closePromptPopover: close,
    promptReadingPosition: () => readingPosition?.() ?? null,
  });
  // Closing folds the history back into the island: its exit ghost (a copy of
  // the last frame) plays the fold toward the island's rect, measured now.
  const close = () => {
    jumpGeneration.current += 1;
    onCancelJump();
    setJumping(null);
    const surface = seedRef.current?.closest<HTMLElement>(".ui-popover");
    if (following && open && surface && anchor.current && !motionIsReduced()) {
      // A fold mid-unfold starts from the open frame, measured without the lift.
      // Only time-based moves end: the list's edge fade runs on its scroll,
      // and a spinner never ends (finish() would throw and strand the close).
      if (typeof surface.getAnimations === "function") {
        for (const animation of surface.getAnimations({ subtree: true })) {
          if (animation.timeline !== document.timeline) continue;
          try { animation.finish(); } catch { /* endless */ }
        }
      }
      const seed = writeSeed(surface, anchor.current);
      writeFoldPaths(surface, anchor.current.getBoundingClientRect(), seed.dy);
      surface.setAttribute("data-fold", "island");
      setFolding(true);
    }
    setOpen(false);
    anchor.current?.focus();
  };
  const jump = async (target: PromptBookmarkTarget) => {
    const generation = ++jumpGeneration.current;
    setJumping(target.id);
    setJumpError(false);
    try {
      await onJump(target);
      if (alive.current && generation === jumpGeneration.current) setOpen(false);
    } catch {
      if (alive.current && generation === jumpGeneration.current) setJumpError(true);
    } finally {
      if (alive.current && generation === jumpGeneration.current) setJumping(null);
    }
  };

  const startDrag = (event: PointerEvent<HTMLButtonElement>) => {
    swallowClick.current = false;
    const area = freeArea.current;
    if (!movable || open || !area || event.button !== 0 || !event.isPrimary) return;
    const rect = event.currentTarget.getBoundingClientRect();
    drag.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      grabX: event.clientX - rect.left,
      grabY: event.clientY - rect.top,
      area: area.getBoundingClientRect(),
      size: { width: rect.width, height: rect.height },
      rtl: getComputedStyle(area).direction === "rtl",
      from: position,
      moved: false,
    };
  };
  const moveDrag = (event: PointerEvent<HTMLButtonElement>) => {
    const current = drag.current;
    if (!current || event.pointerId !== current.pointerId) return;
    if (!current.moved) {
      if (Math.hypot(event.clientX - current.startX, event.clientY - current.startY) < DRAG_THRESHOLD_PX) return;
      current.moved = true;
      // Capture only once it is a drag, so a plain tap never depends on it.
      event.currentTarget.setPointerCapture?.(event.pointerId);
    }
    const next = promptBookmarkFromOffset(
      { left: event.clientX - current.grabX - current.area.left, top: event.clientY - current.grabY - current.area.top },
      current.area,
      current.size,
      current.rtl,
      current.from,
    );
    dragPosition.current = next;
    setLive(next);
  };
  const endDrag = (toggle: HTMLButtonElement) => {
    const current = drag.current;
    drag.current = null;
    if (!current?.moved) return;
    if (toggle.hasPointerCapture?.(current.pointerId)) toggle.releasePointerCapture(current.pointerId);
    // The click that follows a mouse drag must not also open the history.
    swallowClick.current = true;
    const final = dragPosition.current;
    dragPosition.current = null;
    setLive(null);
    if (final) writePromptBookmarkPosition(final);
  };
  // Dragging has a pointer-free equivalent: Shift+Arrow nudges, Shift+Home resets.
  const moveWithKeyboard = (event: KeyboardEvent<HTMLButtonElement>) => {
    const area = freeArea.current;
    if (!movable || open || !area || !event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "Home") {
      event.preventDefault();
      writePromptBookmarkPosition(null);
      return;
    }
    const direction = KEY_DIRECTIONS[event.key];
    if (!direction) return;
    event.preventDefault();
    const bounds = area.getBoundingClientRect();
    const rect = event.currentTarget.getBoundingClientRect();
    writePromptBookmarkPosition(promptBookmarkFromOffset(
      { left: rect.left - bounds.left + direction.x * KEY_STEP_PX, top: rect.top - bounds.top + direction.y * KEY_STEP_PX },
      bounds,
      { width: rect.width, height: rect.height },
      getComputedStyle(area).direction === "rtl",
      position,
    ));
  };

  const toggleOpen = () => { setOffset(0); setJumpError(false); if (open) close(); else setOpen(true); };
  // Following, the history opens on the prompt that left (in full), else on the newest.
  const hereId = following && reveal.index >= 0 ? sections[reveal.index]?.id ?? null : null;
  const focusId = rows.some((target) => target.id === hereId) ? hereId : rows[rows.length - 1]?.id ?? null;
  // The island carries the opening words of the prompt it stands in for.
  const section = following && reveal.index >= 0 ? sections[reveal.index] ?? null : null;
  const words = section ? promptRowLabel(section.preview) || tr("messageActions.emptyPrompt") : "";
  const face = (
    <span key={section?.id ?? "none"} className="prompt-island-words" dir="auto">{words}</span>
  );

  const historyRows = (
    <>
      {(start > 0 || history.hasOlder) && (
        <button type="button" className="prompt-nav-page" disabled={history.busy || jumping !== null}
          aria-label={tr("timeline.loadEarlierHistory")}
          onClick={async () => {
            if (start === 0 && !await history.loadOlder()) return;
            if (alive.current) setOffset((value) => value + rows.length);
          }}>↑</button>
      )}
      {rows.map((target) => (
        <button key={target.id} type="button"
          className={following
            ? `prompt-island-row prompt-bookmark-peek-button${jumping === target.id ? " current" : ""}`
            : `prompt-nav-row prompt-bookmark-peek-button${jumping === target.id ? " current" : ""}`}
          data-here={target.id === hereId || undefined}
          data-focus={target.id === focusId || undefined}
          disabled={jumping !== null}
          aria-busy={jumping === target.id || undefined}
          onClick={() => void jump(target)}>
          <span className={following ? "prompt-island-row-text" : "prompt-nav-row-text"} dir="auto">{promptRowLabel(target.preview) || tr("messageActions.emptyPrompt")}</span>
          {jumping === target.id && <Spinner size="sm" />}
        </button>
      ))}
      {offset > 0 && (
        <button type="button" className="prompt-nav-page" disabled={jumping !== null}
          aria-label={tr("timeline.showLaterMessages")}
          onClick={() => setOffset((value) => Math.max(0, value - RAIL_PANEL_ROWS))}>↓</button>
      )}
      {history.busy && <div className="prompt-bookmark-status ui-meta" role="status"><Spinner size="sm" />{tr("common.loading")}</div>}
      {(history.error || jumpError) && (
        <div className="prompt-bookmark-status ui-meta" role="alert">
          {tr("timeline.promptHistoryFailed")}
          {history.error && <button type="button" className="prompt-nav-page" onClick={() => void history.loadOlder()}>{tr("common.retry")}</button>}
        </div>
      )}
      {history.loaded && prompts.length === 0 && <div className="prompt-bookmark-status ui-meta">{tr("messageActions.emptyPrompt")}</div>}
    </>
  );

  return (
    <div
      ref={freeArea}
      className="prompt-bookmark"
      data-mode={mode}
      data-shown={shown ? "true" : undefined}
      data-open={open || undefined}
      data-filled={tabbed ? "true" : undefined}
      data-dragging={live ? "true" : undefined}
      data-narrow={narrow ? undefined : "off"}
      data-wide={wide ? undefined : "off"}
      style={{
        ...(movable ? { "--prompt-bookmark-x": String(position.x), "--prompt-bookmark-y": String(position.y) } : {}),
        ...(chromeInset > 0 ? { "--prompt-bookmark-chrome": `${chromeInset}px` } : {}),
      } as CSSProperties}
    >
      {following ? (
        <div
          className="prompt-island"
          data-shown={islandOut || undefined}
          data-open={open || folding || undefined}
          data-landed={landed || undefined}
          data-filled={tabbed || undefined}
          style={dock ? { "--prompt-island-w": `${dock.width}px`, "--prompt-island-end": `${dock.end}px` } as CSSProperties : undefined}
        >
          <button
            ref={anchor}
            type="button"
            className="prompt-island-button prompt-island-face"
            aria-expanded={open}
            aria-haspopup="dialog"
            onClick={toggleOpen}
            {...focusHandlers}
          >
            <span className="sr-only">{`${iconLabel}: `}</span>
            {face}
          </button>
        </div>
      ) : (
        <IconButton
          ref={anchor}
          icon={BookmarkIcon}
          label={iconLabel}
          size="sm"
          variant="ghost"
          aria-expanded={open}
          aria-haspopup="dialog"
          aria-describedby={hintId}
          className="prompt-bookmark-toggle"
          onPointerDown={startDrag}
          onPointerMove={moveDrag}
          onPointerUp={(event) => endDrag(event.currentTarget)}
          onPointerCancel={(event) => endDrag(event.currentTarget)}
          onLostPointerCapture={(event) => endDrag(event.currentTarget)}
          onKeyDown={moveWithKeyboard}
          onClick={(event) => {
            // Pointer clicks only: a keyboard or assistive activation (detail 0) is never swallowed.
            if (swallowClick.current && event.detail > 0) { swallowClick.current = false; return; }
            swallowClick.current = false;
            toggleOpen();
          }}
          {...focusHandlers}
        />
      )}
      {movable && <span id={hintId} className="sr-only">{tr("timeline.promptBookmarkMoveHint")}</span>}
      <Popover
        open={open}
        onClose={close}
        anchorRef={anchor}
        side={following ? "down" : "left"}
        align={following ? "end" : "start"}
        compact
        ariaLabel={iconLabel}
        className={`prompt-nav-panel prompt-bookmark-peek${following ? " prompt-island-panel" : ""}`}
        initialFocus={tabbed
          ? ".prompt-bookmark-tabs [aria-selected='true']"
          : following ? ".prompt-island-row[data-focus]" : ".prompt-nav-row"}
        restoreFocus={false}
      >
        {following && <div ref={seedRef} className="prompt-island-seed prompt-island-face" aria-hidden="true">{face}</div>}
        {tabbed ? (
          <Tabs
            size="sm"
            className="prompt-bookmark-tabs"
            label={iconLabel}
            value={activeTab}
            onChange={chooseTab}
            tabs={[
              ...shownTabs.map((tab) => ({ id: tab.id, label: tab.label() })),
              { id: PROMPTS_TAB_ID, label: tr("timeline.promptsTab") },
            ]}
          />
        ) : movable ? <div className="prompt-bookmark-heading ui-meta">{tr("messageActions.promptNavigation")}</div> : null}
        {activePackageTab && sessionId && (
          <SlotBoundary slot={PROMPT_TABS_SLOT} item={activePackageTab.item} context={tabContext("tab")} />
        )}
        {activeTab === PROMPTS_TAB_ID && (following ? <div className="prompt-island-list">{historyRows}</div> : historyRows)}
        {!tabbed && sessionId && packageTabs.map((tab) => (
          <SlotBoundary key={tab.id} slot={PROMPT_TABS_SLOT} item={tab.item} context={tabContext("footer")} />
        ))}
      </Popover>
    </div>
  );
}

