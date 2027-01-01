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
  HANDOFF_HOLD_PX,
  promptDockWidth,
  promptHandoff,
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
import { promptGap } from "../timelineFollow.ts";
import { timelineLiftRunning, timelineShift } from "../timelineLift.ts";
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
/** Where the island's face is in the scroll-linked hand-over: behind the dock
 * line, on its way out (or back), or whole. */
type HandoffPhase = "in" | "partial" | "out";
/** The gap under the island that its face's rise adds to its height
 * (styles.css `--prompt-island-rise`: the dock height plus `--space-2`). */
const RISE_GAP_PX = 8;
/** Scroll offsets are whole pixels and layout is not: a prompt within this
 * much of its place at the top stands there. */
const PIXEL_SNAP_PX = 1;

/** The island unfolding into the history, and folding back. The fold is the
 * Popover's exit ghost (styles.css `prompt-island-fold`, same length). */
const UNFOLD_MS = 460;
const FOLD_MS = 340;
const UNFOLD_EASE = "cubic-bezier(0.32, 0.72, 0, 1)";
/** How far past its own edges the open history is unclipped, for its shadow. */
const SHADOW_ROOM_PX = 32;
/** The island's words hand over to the same words on its bubble's first line,
 * which sits right under them; then the island's edge leaves that line. */
const HANDOVER_MS = 140;
const FACE_FADE_DELAY_MS = 40;
const FACE_FADE_MS = 160;
/** The other bubbles are there from the first frame, a little faint, and
 * brighten outward from the island's own one. */
const OTHERS_FROM_OPACITY = 0.35;
const OTHERS_BRIGHTEN_MS = 260;
const OTHERS_STAGGER_MS = 16;
/** The own bubble's wash comes in under it once the words have handed over. */
const WASH_DELAY_MS = 60;
const WASH_MS = 260;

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

function finite(value: number, fallback = 0): number {
  return Number.isFinite(value) ? value : fallback;
}

/** How the open history sits on the island at the unfold's first frame and
 * the fold's last: lifted by `dy` and clipped to the island's rect, in the
 * island's own corner (the floating islands' role, never past a capsule),
 * with the island's own bubble moved along its line by `dx`, so that
 * bubble's first line lies exactly under the island's words (with no such
 * bubble, the history's top meets the island's). The pill is then a window
 * onto that line: opening widens the window while the line rides to its
 * place in the list, and closing narrows it back onto the pill, so no bubble
 * is ever squeezed into the pill or crosses another. Only that line and the
 * face travel sideways; the history keeps its own inline edges, so it never
 * swings past the island's edge or the screen's. The face
 * (`.prompt-island-seed`) sits on the island inside the lifted frame. */
function liftOf(surface: HTMLElement, island: HTMLElement) {
  const s = surface.getBoundingClientRect();
  const i = island.getBoundingClientRect();
  const words = island.querySelector<HTMLElement>(".prompt-island-words")?.getBoundingClientRect() ?? null;
  const line = surface.querySelector<HTMLElement>(".prompt-island-row[data-here] .prompt-island-row-text");
  let dx = 0;
  let dy = i.top - s.top;
  const text = line?.getBoundingClientRect();
  const style = line ? getComputedStyle(line) : null;
  const lineHeight = style ? finite(Number.parseFloat(style.lineHeight), finite(Number.parseFloat(style.fontSize), 16) * 1.38) : 0;
  // Only a line the list shows (it scrolls) can be the window's.
  const list = line?.closest(".prompt-island-list")?.getBoundingClientRect();
  const shown = text && (!list || list.height === 0 || (text.top >= list.top - 1 && text.top + lineHeight <= list.bottom + 1));
  if (words && text && style && shown) {
    dx = style.direction === "rtl" ? words.right - text.right : words.left - text.left;
    dy = words.top + words.height / 2 - (text.top + Math.min(lineHeight, text.height || lineHeight) / 2);
  }
  const top = s.top + dy;
  const inset = { top: i.top - top, right: s.right - i.right, bottom: top + s.height - i.bottom, left: i.left - s.left };
  const corner = Number.parseFloat(getComputedStyle(island).borderTopLeftRadius);
  const round = Math.min(i.height / 2, Number.isFinite(corner) ? corner : i.height / 2);
  const frame = getComputedStyle(surface);
  return {
    dx,
    dy,
    clip: `inset(${inset.top}px ${inset.right}px ${inset.bottom}px ${inset.left}px round ${round}px)`,
    /** The face's place in the history's padding box. */
    top: inset.top - finite(Number.parseFloat(frame.borderTopWidth)),
    right: inset.right - finite(Number.parseFloat(frame.borderRightWidth)),
    width: i.width,
    height: i.height,
  };
}

/** The lift, left on the history for its fold (an exit ghost: a copy of the
 * last frame, which reads it from these values) and for the face. */
function writeLift(surface: HTMLElement, island: HTMLElement): ReturnType<typeof liftOf> {
  const lift = liftOf(surface, island);
  surface.style.setProperty("--prompt-island-seed-dx", `${lift.dx}px`);
  surface.style.setProperty("--prompt-island-seed-dy", `${lift.dy}px`);
  surface.style.setProperty("--prompt-island-seed-clip", lift.clip);
  surface.style.setProperty("--prompt-island-seed-top", `${lift.top}px`);
  surface.style.setProperty("--prompt-island-seed-right", `${lift.right}px`);
  surface.style.setProperty("--prompt-island-seed-w", `${lift.width}px`);
  surface.style.setProperty("--prompt-island-seed-h", `${lift.height}px`);
  return lift;
}

/** The history as a few of the prompts' own bubbles, or (legacy) plain rows.
 * At most eight render, regardless of transcript length. `narrow`/`wide` say
 * which side of the rail breakpoint shows it; CSS hides it on the other.
 *
 * Following (`island`), each prompt bubble scrolls on past the top of the
 * reading area, and as it goes up behind that line the island comes out of
 * the same line, at the scroll's own pace, as a pill on the bubble's own
 * edge with the prompt's opening words (`promptHandoff`,
 * `--prompt-island-reveal`); scrolling back, the pill goes back into the
 * line as the bubble comes out of it, and the next prompt coming up to the
 * line pushes it in the same way. It stays out while the reader reads on
 * for `HANDOFF_HOLD_PX`, then dives away while the chat scrolls down; looking
 * back up, or resting just after a prompt went, it surfaces on its own time
 * (styles.css `prompt-island-surface`; promptBookmarkReveal.ts).
 * A tap opens the island itself into the history as a window onto its own
 * bubble, and closing narrows the history back into it (writeLift).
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
  const islandRef = useRef<HTMLDivElement>(null);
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
  const [phase, setPhase] = useState<HandoffPhase>("out");
  const [dock, setDock] = useState<Dock | null>(null);
  const [keyboardFocus, setKeyboardFocus] = useState(false);
  const held = keyboardFocus || open || folding;
  const islandOut = following && ((reveal.away && !tucked && phase !== "in") || held);
  // Out by the scroll, the face follows it; out any other way (the reader
  // looking back, or resting after a prompt went), it surfaces on its own time.
  const wasOut = useRef(false);
  const timedSurface = useRef(false);
  if (islandOut !== wasOut.current) {
    timedSurface.current = islandOut && phase === "out";
    wasOut.current = islandOut;
  }
  // Once the scroll takes the face over, it has no time of its own any more.
  if (phase !== "out") timedSurface.current = false;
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
  // A rail floating over the chat's edge, or a sign in its corner, would otherwise
  // lie on the icon and take its clicks. The area ends where that starts, measured for
  // the same reason as the prompt rail: the chrome changes with the window.
  const [chromeInset, setChromeInset] = useState(0);
  useLayoutEffect(() => {
    const area = freeArea.current;
    const viewport = area?.parentElement;
    if (!area || !viewport) return;
    const shell = area.closest(".app-shell") ?? area.ownerDocument;
    const obstacles = Array.from(shell.querySelectorAll<HTMLElement>(".railbar, .sidebar, .session-corner"));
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
  /** The chat being watched and the prompt that owned its top last: a prompt
   *  joining the list is no reason for a tucked island to come out. */
  const watched = useRef<{ sessionId: string | null; owner: string | null }>({ sessionId: null, owner: null });
  useEffect(() => {
    const scroller = scrollerRef?.current;
    if (movable || !scroller) {
      awayRef.current = false;
      watched.current = { sessionId: null, owner: null };
      setReveal(NO_PROMPT_ABOVE);
      setTucked(false);
      return;
    }
    const ids = sectionIds === "" ? [] : sectionIds.split("\n");
    const known = watched.current.sessionId === sessionId;
    if (!known) watched.current = { sessionId, owner: null };
    intentRef.current = { ...scrollIntent(scroller.scrollTop), tucked: known && intentRef.current.tucked };
    let frame = 0;
    let rest: ReturnType<typeof setTimeout> | undefined;
    /** A prompt went up past the line and its island has not surfaced yet. */
    let departed = false;
    /** The last move was a followed tail growing at the end, not the reader. */
    let carried = false;
    /** Where the reader was when the prompt they read on from went up. */
    let holdFrom: number | null = null;
    /** How much of the offset is the transcript's own layout, not their way. */
    let shift = timelineShift(scroller);
    let height = scroller.scrollHeight;
    const measure = () => {
      frame = 0;
      const area = freeArea.current;
      const rendered = scroller.querySelector("[data-msg-id], [data-pending-send]") !== null;
      const boxes = rendered ? promptRowBoxes(scroller, ids) : [];
      const readingTop = rendered ? timelineVisibleArea(scroller).top : 0;
      const rowGap = Number.parseFloat(getComputedStyle(scroller).rowGap);
      const next = rendered ? promptReveal(boxes, readingTop, awayRef.current) : NO_PROMPT_ABOVE;
      const column = scroller.clientWidth;
      const areaBox = area?.getBoundingClientRect();
      const rtl = area ? getComputedStyle(area).direction === "rtl" : false;
      const top = scroller.scrollTop;
      const scrollHeight = scroller.scrollHeight;
      const maxTop = scrollHeight - scroller.clientHeight;
      const grew = scrollHeight > height;
      height = scrollHeight;
      const shifted = timelineShift(scroller) - shift;
      if (shifted !== 0) {
        shift += shifted;
        intentRef.current = { ...intentRef.current, top: intentRef.current.top + shifted };
        if (holdFrom !== null) holdFrom += shifted;
      }
      const moved = Math.min(Math.max(0, top), Math.max(0, maxTop)) !== intentRef.current.top;
      if (moved) carried = grew && top >= maxTop - 1;
      let handedOver = false;
      if (!next.away) {
        departed = false;
        holdFrom = null;
      } else if (!awayRef.current || ids[next.index] !== watched.current.owner) {
        departed = true;
        // The reader's own move took the prompt up: its island comes out of
        // the line as it goes, and stays out a while as they read on.
        if (moved && !carried) { holdFrom = top; handedOver = true; }
      }
      watched.current.owner = ids[next.index] ?? null;
      awayRef.current = next.away;
      setReveal((current) => (current.index === next.index && current.away === next.away ? current : next));
      // How far the island is out of the line, written straight to its style
      // once a frame; only the phase is state.
      const rise = (islandRef.current?.offsetHeight ?? 0) + RISE_GAP_PX;
      const handoff = rendered ? promptHandoff(boxes, next.index, readingTop, rise, promptGap(rowGap) + PIXEL_SNAP_PX) : 0;
      islandRef.current?.style.setProperty("--prompt-island-reveal", String(Math.round(handoff * 1000) / 1000));
      const nextPhase: HandoffPhase = handoff >= 1 ? "out" : handoff <= 0 ? "in" : "partial";
      setPhase((current) => (current === nextPhase ? current : nextPhase));
      // Open, the history holds the island; its scroll offset still follows.
      const wasTucked = intentRef.current.tucked;
      intentRef.current = openRef.current
        ? scrollIntent(top)
        : followScrollIntent(intentRef.current, top, maxTop);
      const holding = holdFrom !== null && top - holdFrom < HANDOFF_HOLD_PX;
      if (!openRef.current && (handedOver || (holding && !wasTucked)) && intentRef.current.tucked) {
        intentRef.current = { ...intentRef.current, travel: 0, tucked: false };
      }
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
        // Never past the area's own end: a narrow chat has a sign or a rail there.
        const end = Math.max(0, rtl ? box.left - areaBox.left : areaBox.right - box.right);
        setDock((current) => (current && Math.abs(current.width - width) < 0.5 && Math.abs(current.end - end) < 0.5 ? current : { width, end }));
      }
      // One scroll write, then the bubbles glide there (timelineLift.ts): the
      // island goes with them, frame by frame, and ends where they do.
      if (timelineLiftRunning(scroller, ".msg.user")) schedule();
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
  }, [movable, scrollerRef, sectionIds, sessionId, chromeInset]);
  // Keyboard focus keeps it out, so focus is never dropped from under someone;
  // a tap's focus does not, or the island would linger over a returned prompt.
  const noteFocus = (event: FocusEvent<HTMLElement>) => {
    let visible = true;
    try { visible = event.currentTarget.matches(":focus-visible"); } catch { /* no :focus-visible: treat as keyboard */ }
    setKeyboardFocus(visible);
  };
  const focusHandlers = { onFocus: noteFocus, onBlur: () => setKeyboardFocus(false) };

  // The island opens into the history as a window onto its own bubble: the
  // first painted frame is the island's rect, with the first line of that
  // bubble lying right under the island's words (writeLift). Those words
  // hand over to the same words beneath and the island's edge leaves, while
  // the window widens to the whole history and the line rides to its place.
  // The other bubbles are there from the first frame, a little faint, and
  // brighten outward from it, so the growing window is never empty. The frame
  // callback runs once the anchored position has been committed, before paint.
  useLayoutEffect(() => {
    if (!open || movable) return;
    const frame = requestAnimationFrame(() => {
      const surface = seedRef.current?.closest<HTMLElement>(".ui-popover");
      const island = anchor.current;
      const face = seedRef.current;
      if (!surface || !island || !face || motionIsReduced() || typeof surface.animate !== "function") return;
      const lift = writeLift(surface, island);
      const radius = Number.parseFloat(getComputedStyle(surface).borderTopLeftRadius) || 0;
      const moving = { duration: UNFOLD_MS, easing: UNFOLD_EASE };
      surface.animate([
        { translate: `0 ${lift.dy}px`, clipPath: lift.clip },
        { translate: "0 0", clipPath: `inset(-${SHADOW_ROOM_PX}px round ${radius + SHADOW_ROOM_PX}px)` },
      ], moving);
      if (lift.dx !== 0) face.animate([{ translate: "0 0" }, { translate: `${-lift.dx}px 0` }], moving);
      face.querySelector<HTMLElement>(".prompt-island-words")?.animate(
        [{ opacity: 1 }, { opacity: 0 }], { duration: HANDOVER_MS, easing: "linear", fill: "both" });
      face.animate([{ opacity: 1 }, { opacity: 0 }], { duration: FACE_FADE_MS, delay: FACE_FADE_DELAY_MS, easing: "linear", fill: "both" });
      const rows = [...surface.querySelectorAll<HTMLElement>(".prompt-island-row")];
      const own = rows.findIndex((row) => row.hasAttribute("data-here"));
      const pivot = own >= 0 ? own : rows.findIndex((row) => row.hasAttribute("data-focus"));
      rows.forEach((row, index) => {
        if (index === own) {
          if (lift.dx !== 0) row.animate([{ translate: `${lift.dx}px 0` }, { translate: "0 0" }], moving);
          row.querySelector<HTMLElement>(".prompt-island-row-text")?.animate(
            [{ opacity: 0 }, { opacity: 1 }], { duration: HANDOVER_MS, easing: "linear", fill: "backwards" });
          const wash = getComputedStyle(row).backgroundColor;
          if (wash) {
            row.animate([{ backgroundColor: "transparent" }, { backgroundColor: wash }],
              { duration: WASH_MS, delay: WASH_DELAY_MS, easing: "ease-out", fill: "backwards" });
          }
          return;
        }
        const distance = pivot >= 0 ? Math.abs(index - pivot) : rows.length - 1 - index;
        row.animate([{ opacity: OTHERS_FROM_OPACITY }, { opacity: 1 }], {
          duration: OTHERS_BRIGHTEN_MS,
          delay: FACE_FADE_DELAY_MS + OTHERS_STAGGER_MS * Math.min(distance, 6),
          easing: "ease-out",
          fill: "backwards",
        });
      });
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
  // the last frame) narrows the window back onto the island's rect, measured
  // now, its own bubble's first line landing under the island's words.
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
      writeLift(surface, anchor.current);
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
          ref={islandRef}
          className="prompt-island"
          data-shown={islandOut || undefined}
          data-phase={phase}
          data-surface={(islandOut && timedSurface.current) || undefined}
          data-held={held || undefined}
          data-exit={islandOut ? undefined : phase !== "out" ? "handoff" : reveal.away ? undefined : "return"}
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

